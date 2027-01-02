import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createDecisionClient, type DecisionClient, type DecisionClientConfig } from '../ai/decision-client.ts';
import { type ForgeInstance, resolveForgeInstances } from '../forge/instances.ts';
import { createLogger, type StructuredLogger } from '../logging/logger.ts';
import { type FileSink, fileSink, stdioSink } from '../logging/sink.ts';
import { createScheduleService, type ScheduleService } from '../schedule/service.ts';
import { DeliveryStore } from '../store/delivery-store.ts';
import { JobStore } from '../store/job-store.ts';
import type { Config, DirectConfig, Fetch, Logger, RepositoryInstanceRouting } from '../types.ts';
import { DEFAULT_RETRY, DEFAULT_TIMEOUT_MS, resilientFetch } from '../utils/resilient-fetch.ts';
import { parseFactoryProfiles } from './config/factory-profiles.ts';
import { loadConfig, type TrustedFileSettings } from './config/load.ts';
import { type ConfigFile, decodeRepositoryInstanceBindings, readConfigFile } from './config-file.ts';
import { Scope, token } from './container.ts';
import { createCheckRegistry } from './extensions.ts';
import { createEnvironmentService, type EnvironmentService } from './environment.ts';
import { createFileService, type FileService, type StateFiles } from './files.ts';
import { createMigrationService } from './migrations.ts';
import {
  checkRegistryService,
  clockService,
  directConfig,
  fetchService,
  jobLedger,
  loggerService,
  notifierService,
  stateFilesService,
  tracingService,
} from './tokens.ts';

const fileService = token<FileService>('forgehands.files');
const scheduleService = token<ScheduleService>('forgehands.schedule');
const decisionClient = token<DecisionClient>('ai.decision-client');
const configService = token<ReturnType<typeof createConfigService>>('forgehands.config');
const environmentService = token<EnvironmentService>('forgehands.environment');
const migrationService = token<MigrationService>('forgehands.migrations');
const deliveryStore = token<DeliveryStore>('forgehands.delivery-store');
const jobStore = token<JobStore | null>('forgehands.job-store');
type MigrationService = ReturnType<typeof createMigrationService>;

// The scheduler and history read these fields from the same object on each operation.
// Routes, identity, security policy and persisted paths have startup-only consumers.
const live = {
  MAX_CONCURRENT: 'maxConcurrent',
  MAX_CONCURRENT_PER_TIER: 'maxConcurrentPerTier',
  MAX_RUNS_PER_HOUR: 'maxRunsPerHour',
  RUN_HISTORY: 'runHistory',
  RUN_HISTORY_PARENT_CONTEXT: 'runHistoryParentContext',
  RUN_HISTORY_TICKET_SNAPSHOT: 'runHistoryTicketSnapshot',
  STATUS_HIDE_DAYS: 'statusHideDays',
} as const satisfies Record<string, keyof DirectConfig>;
const liveNames = new Set<string>(Object.keys(live));
const liveFields = Object.values(live);

function applyField<K extends keyof DirectConfig>(current: DirectConfig, next: DirectConfig, key: K): void {
  current[key] = next[key];
}

// The registry of the built-in workflow checks; the composition root builds it once, and the operator config can only select from it.
const checkRegistry = createCheckRegistry();

function configFromFile(
  files: FileService,
  path: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  file: ConfigFile,
): {
  settings: NodeJS.ProcessEnv;
  trusted: TrustedFileSettings;
  repositoryInstances: unknown;
  repositoryInstanceRouting: RepositoryInstanceRouting;
} {
  const effective: NodeJS.ProcessEnv = Object.assign(Object.create(null), environment, file.settings);
  // Checked here so a bad forges list stops the start (or is refused on reload) and names the entry at fault.
  const forgeInstances: ForgeInstance[] = resolveForgeInstances(file.forges, effective);
  // Checked here like the forges list, so a profile that names an unregistered check stops the start or refuses a reload.
  const factoryProfiles = parseFactoryProfiles(file.factoryProfiles, checkRegistry);
  // The bindings snapshot carries only what routing reads: names, URLs and kinds, never a token or webhook secret.
  const repositoryInstanceRouting: RepositoryInstanceRouting = {
    bindings: decodeRepositoryInstanceBindings(file.repositoryInstances),
    instances: new Map(forgeInstances.map((instance) => [instance.name, { url: instance.url, kind: instance.kind }])),
  };
  const legacyPaths = Boolean(environment.DATA_FILE || environment.JOBS_FILE);
  if (file.dataDirectory !== undefined && legacyPaths)
    throw new Error('storage.directory cannot be combined with DATA_FILE or JOBS_FILE');
  if (!legacyPaths) {
    const directory = files.stateDirectory(file.dataDirectory ?? dirname(resolve(path)));
    effective.DATA_FILE = join(directory, 'deliveries.json');
    effective.JOBS_FILE = join(directory, 'jobs.json');
  }
  return {
    settings: effective,
    trusted: {
      repositoryCredentials: file.repositoryCredentials,
      forgeInstances,
      factoryProfiles,
      // The definitions are checked against the routes of the start in loadConfig; the registry is the one the checks are selected from.
      workflows: file.workflows === undefined ? undefined : { raw: file.workflows, checks: checkRegistry },
    },
    repositoryInstances: file.repositoryInstances,
    repositoryInstanceRouting,
  };
}

function createConfigService(source: EnvironmentService, files: FileService, migrations: MigrationService) {
  const environment = source.values;
  const name = environment.FORGEHANDS_CONFIG_FILE;
  const path = name === undefined ? null : resolve(name || '/app/data/config.yaml');
  const startup = path ? migrations.load(path) : null;
  const fromFile = path && startup ? configFromFile(files, path, environment, startup.file) : null;
  let effective = fromFile?.settings ?? environment;
  let trusted: TrustedFileSettings = fromFile?.trusted ?? {};
  let repositoryInstances = fromFile?.repositoryInstances;
  const config = loadConfig(effective, console, environment, trusted);
  if (fromFile) config.repositoryInstanceRouting = fromFile.repositoryInstanceRouting;
  if (fromFile) config.forgeInstances = fromFile.trusted.forgeInstances;
  startup?.commit();
  let stop: (() => void) | undefined;

  function watch(report: (message: string) => void = console.info): () => void {
    if (!path) return () => {};
    if (stop) return stop;
    let previousProblem = '';
    function problem(message: string) {
      // Do not log raw file contents or errors from runtime config parsers.
      if (message !== previousProblem) report(message);
      previousProblem = message;
    }
    const change = () => {
      try {
        const file = configFromFile(files, path, environment, readConfigFile(files, path));
        const next = file.settings;
        const changed = [...new Set([...Object.keys(effective), ...Object.keys(next)])].filter(
          (k) => effective[k] !== next[k],
        );
        // The repository-credential policy is not a live setting, so a change to it is refused like any other restart-only change.
        if (JSON.stringify(trusted.repositoryCredentials) !== JSON.stringify(file.trusted.repositoryCredentials))
          changed.push('openHands.repositoryCredentials');
        // Factory profiles are restart-only too: they are read once at startup, so a changed profile takes effect at the next start. A run
        // keeps the revision it started with on its job.
        if (JSON.stringify(trusted.factoryProfiles) !== JSON.stringify(file.trusted.factoryProfiles))
          changed.push('factory_profiles');
        // Workflow definitions are restart-only for the same reason: they are read once, and a run keeps the revision it started with.
        if (JSON.stringify(trusted.workflows?.raw) !== JSON.stringify(file.trusted.workflows?.raw))
          changed.push('workflows');
        // The repository-to-instance bindings are read once at startup, so any change to the raw map waits for a restart; no key or
        // value from it is ever included in the log.
        if (!isDeepStrictEqual(repositoryInstances, file.repositoryInstances)) changed.push('repositoryInstances');
        if (changed.length === 0) {
          previousProblem = '';
          return;
        }
        if (changed.some((key) => !liveNames.has(key))) {
          problem('ForgeHands config not reloaded: changes include restart-only settings.');
          return;
        }
        // Validate the entire candidate before assigning even a single field.
        const candidate = loadConfig(next, { error: () => {} }, environment, file.trusted);
        for (const field of liveFields) applyField(config, candidate, field);
        effective = next;
        trusted = file.trusted;
        repositoryInstances = file.repositoryInstances;
        previousProblem = '';
        report('ForgeHands live settings reloaded.');
      } catch {
        problem(
          'ForgeHands config not reloaded: file is missing, invalid or unreadable; previous settings remain active.',
        );
      }
    };
    const unwatch = files.watch(path, change);
    function unsubscribe() {
      if (stop !== unsubscribe) return;
      unwatch();
      stop = undefined;
    }
    stop = unsubscribe;
    change();
    return unsubscribe;
  }
  return { config, watch };
}

export interface AiServices {
  readonly decisions: DecisionClient;
}

/** Compose an isolated AI scope. Importing or composing it does not contact a provider. */
export function createAiServices(config: DecisionClientConfig, request: Fetch): AiServices {
  const scope = new Scope();
  const decisionConfig = { ...config };
  scope.provide(decisionClient, () => createDecisionClient(decisionConfig, request));
  return Object.freeze({ decisions: scope.resolve(decisionClient) });
}

// Legacy constructors support standalone tools and tests without booting ForgeHands.
let standaloneScope: Scope | undefined;
function standaloneFiles(): FileService {
  if (!standaloneScope) {
    standaloneScope = new Scope();
    standaloneScope.provide(fileService, () => createFileService());
  }
  return standaloneScope.resolve(fileService);
}

export class StandaloneJobStore extends JobStore {
  constructor(file: string, logger: Logger = console, files: StateFiles = standaloneFiles()) {
    super(file, logger, files);
  }
}

export class StandaloneDeliveryStore extends DeliveryStore {
  constructor(file: string, files: StateFiles = standaloneFiles()) {
    super(file, files);
  }
}

// The root scope of the application. Values that come from the process (the environment, the clock, fetch) are registered here; the
// stores, the logger and the config are built from them. The scope is returned so that the entry point can register the dispatcher
// and the tracing, which are created after the services, and dispose them at shutdown.
export function createForgeHandsServices(env: NodeJS.ProcessEnv = process.env) {
  const snapshot = createEnvironmentService(env);
  const scope = new Scope();
  scope.value(environmentService, snapshot);
  scope.provide(fileService, () => createFileService());
  scope.provide(stateFilesService, (s) => s.resolve(fileService));
  scope.provide(migrationService, (s) => createMigrationService(s.resolve(environmentService), s.resolve(fileService)));
  // The logger needs the log settings, so it is built after the config is loaded. Config problems before that use the console.
  scope.provide(configService, (s) =>
    createConfigService(s.resolve(environmentService), s.resolve(fileService), s.resolve(migrationService)),
  );
  const { config, watch } = scope.resolve(configService);
  // A file is opened here, so an unwritable LOG_FILE stops the start with a clear message.
  const file: FileSink | null = config.log.file ? fileSink(config.log.file) : null;
  const logger = createLogger({ sink: file ?? stdioSink(), level: config.log.level });
  scope.value(loggerService, logger);
  scope.value(directConfig, config);
  scope.value(clockService, Date.now);
  scope.value(checkRegistryService, checkRegistry);
  // The one HTTP client: every call of the application (forges, OpenHands, webhooks, AI endpoints) goes through it.
  scope.value(
    fetchService,
    resilientFetch(fetch, {
      timeoutMs: DEFAULT_TIMEOUT_MS,
      retry: DEFAULT_RETRY,
      log: (message) => logger.log?.(message),
    }),
  );
  scope.value(scheduleService, createScheduleService(config.timezone));
  scope.provide(deliveryStore, (s) => new DeliveryStore(config.dataFile, s.resolve(fileService)));
  const jobs = config.jobsFile;
  scope.provide(jobStore, (s) => (jobs === null ? null : new JobStore(jobs, logger, s.resolve(fileService))));
  scope.provide(jobLedger, (s) => {
    const store = s.resolve(jobStore);
    if (!store) throw new Error('no job ledger is configured');
    return store;
  });
  return Object.freeze({
    config,
    files: scope.resolve(fileService),
    deliveries: scope.resolve(deliveryStore),
    jobs: scope.resolve(jobStore),
    logger,
    send: scope.resolve(fetchService),
    schedule: scope.resolve(scheduleService),
    scope,
    /** Closes the log file, if one is configured. Call it once at shutdown, after the last log line. */
    closeLog: () => file?.close() ?? Promise.resolve(),
    watchConfig: (report: (message: string) => void = (message) => logger.info(message)) => watch(report),
  });
}
