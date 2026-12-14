import 'reflect-metadata';
import { dirname, join, resolve } from 'node:path';
import { container, instanceCachingFactory, type DependencyContainer } from 'tsyringe';
import { createDecisionClient, type DecisionClient, type DecisionClientConfig } from '../ai/decision-client.ts';
import { loadConfig } from './config/load.ts';
import { DeliveryStore } from '../store/delivery-store.ts';
import { JobStore } from '../store/job-store.ts';
import type { Config, DirectConfig, Logger } from '../types.ts';
import { resolveForgeInstances } from '../forge/instances.ts';
import { type ConfigFile, readConfigFile } from './config-file.ts';
import { createEnvironmentService, type EnvironmentService } from './environment.ts';
import { createFileService, type FileService, type StateFiles } from './files.ts';
import { createMigrationService } from './migrations.ts';
import { createLogger, type StructuredLogger } from '../logging/logger.ts';
import { createScheduleService, type ScheduleService } from '../schedule/service.ts';
import { fileSink, stdioSink, type FileSink } from '../logging/sink.ts';

const fileService = Symbol('forgehands.files');
const loggerService = Symbol('forgehands.logger');
const scheduleService = Symbol('forgehands.schedule');
const decisionClient = Symbol('ai.decision-client');
const configService = Symbol('forgehands.config');
const environmentService = Symbol('forgehands.environment');
const migrationService = Symbol('forgehands.migrations');
const deliveryStore = Symbol('forgehands.delivery-store');
const jobStore = Symbol('forgehands.job-store');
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

function configFromFile(
  files: FileService,
  path: string,
  environment: Readonly<NodeJS.ProcessEnv>,
  file: ConfigFile,
): NodeJS.ProcessEnv {
  const effective: NodeJS.ProcessEnv = Object.assign(Object.create(null), environment, file.settings);
  // Checked here so a bad forges list stops the start (or is refused on reload) and names the entry at fault.
  resolveForgeInstances(file.forges, effective);
  const legacyPaths = Boolean(environment.DATA_FILE || environment.JOBS_FILE);
  if (file.dataDirectory !== undefined && legacyPaths)
    throw new Error('storage.directory cannot be combined with DATA_FILE or JOBS_FILE');
  if (!legacyPaths) {
    const directory = files.stateDirectory(file.dataDirectory ?? dirname(resolve(path)));
    effective.DATA_FILE = join(directory, 'deliveries.json');
    effective.JOBS_FILE = join(directory, 'jobs.json');
  }
  return effective;
}

function createConfigService(source: EnvironmentService, files: FileService, migrations: MigrationService) {
  const environment = source.values;
  const name = environment.FORGEHANDS_CONFIG_FILE;
  const path = name === undefined ? null : resolve(name || '/app/data/config.yaml');
  const startup = path ? migrations.load(path) : null;
  let effective = path && startup ? configFromFile(files, path, environment, startup.file) : environment;
  const config = loadConfig(effective, console, environment);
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
        const next = configFromFile(files, path, environment, readConfigFile(files, path));
        const changed = [...new Set([...Object.keys(effective), ...Object.keys(next)])].filter(
          (k) => effective[k] !== next[k],
        );
        if (changed.length === 0) {
          previousProblem = '';
          return;
        }
        if (config.mode !== 'direct' || changed.some((key) => !liveNames.has(key))) {
          problem('ForgeHands config not reloaded: changes include restart-only settings.');
          return;
        }
        // Validate the entire candidate before assigning even a single field.
        const candidate = loadConfig(next, { error: () => {} }, environment);
        if (candidate.mode !== 'direct') return;
        for (const field of liveFields) applyField(config, candidate, field);
        effective = next;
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

function createServiceContainer(): DependencyContainer {
  const scope = container.createChildContainer();
  scope.register<FileService>(fileService, { useFactory: instanceCachingFactory(createFileService) });
  return scope;
}

export interface AiServices {
  readonly decisions: DecisionClient;
}

/** Compose an isolated AI scope. Importing or composing it does not contact a provider. */
export function createAiServices(config: DecisionClientConfig, request: typeof fetch = fetch): AiServices {
  const scope = createServiceContainer();
  const decisionConfig = { ...config };
  scope.register<DecisionClient>(decisionClient, {
    useFactory: instanceCachingFactory(() => createDecisionClient(decisionConfig, request)),
  });
  return Object.freeze({ decisions: scope.resolve<DecisionClient>(decisionClient) });
}

// Legacy constructors support standalone tools and tests without booting ForgeHands.
let standaloneScope: DependencyContainer | undefined;
function standaloneFiles(): FileService {
  standaloneScope ??= createServiceContainer();
  return standaloneScope.resolve<FileService>(fileService);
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

export function createForgeHandsServices(env: NodeJS.ProcessEnv = process.env) {
  const snapshot = createEnvironmentService(env);
  const scope = createServiceContainer();
  scope.register<EnvironmentService>(environmentService, { useValue: snapshot });
  scope.register<MigrationService>(migrationService, {
    useFactory: instanceCachingFactory((scope) =>
      createMigrationService(
        scope.resolve<EnvironmentService>(environmentService),
        scope.resolve<FileService>(fileService),
      ),
    ),
  });
  // The logger needs the log settings, so it is built after the config is loaded. Config problems before that use the console.
  scope.register(configService, {
    useFactory: instanceCachingFactory((scope) =>
      createConfigService(
        scope.resolve<EnvironmentService>(environmentService),
        scope.resolve<FileService>(fileService),
        scope.resolve<MigrationService>(migrationService),
      ),
    ),
  });
  const { config, watch } = scope.resolve<ReturnType<typeof createConfigService>>(configService);
  // A file is opened here, so an unwritable LOG_FILE stops the start with a clear message.
  const file: FileSink | null = config.log.file ? fileSink(config.log.file) : null;
  const logger = createLogger({ sink: file ?? stdioSink(), level: config.log.level });
  scope.register<StructuredLogger>(loggerService, { useValue: logger });
  scope.register<ScheduleService>(scheduleService, { useValue: createScheduleService(config.timezone) });
  scope.register<DeliveryStore>(deliveryStore, {
    useFactory: instanceCachingFactory(
      (scope) => new DeliveryStore(config.dataFile, scope.resolve<FileService>(fileService)),
    ),
  });
  const jobs = config.mode === 'direct' ? config.jobsFile : null;
  scope.register<JobStore | null>(jobStore, {
    useFactory: instanceCachingFactory((scope) =>
      jobs === null ? null : new JobStore(jobs, logger, scope.resolve<FileService>(fileService)),
    ),
  });
  return Object.freeze({
    config,
    files: scope.resolve<FileService>(fileService),
    deliveries: scope.resolve<DeliveryStore>(deliveryStore),
    jobs: scope.resolve<JobStore | null>(jobStore),
    logger: scope.resolve<StructuredLogger>(loggerService),
    schedule: scope.resolve<ScheduleService>(scheduleService),
    /** Closes the log file, if one is configured. Call it once at shutdown, after the last log line. */
    closeLog: () => file?.close() ?? Promise.resolve(),
    watchConfig: (report: (message: string) => void = (message) => logger.info(message)) => watch(report),
  });
}
