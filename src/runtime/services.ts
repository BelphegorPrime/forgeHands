import { dirname, join, resolve } from 'node:path';
import { container, instanceCachingFactory } from 'tsyringe';
import { loadConfig } from '../config.ts';
import type { Config, DirectConfig } from '../types.ts';
import { readConfigFile } from './config-file.ts';
import { createFileService, type FileService } from './files.ts';

const configService = Symbol('forgehands.config');
const fileService = Symbol('forgehands.state-files');

// The scheduler and history read these fields from the same object on each operation.
// Routes, identity, security policy and persisted paths have startup-only consumers.
const live = {
  MAX_CONCURRENT: 'maxConcurrent',
  MAX_CONCURRENT_PER_TIER: 'maxConcurrentPerTier',
  MAX_RUNS_PER_HOUR: 'maxRunsPerHour',
  RUN_HISTORY: 'runHistory',
  RUN_HISTORY_PARENT_CONTEXT: 'runHistoryParentContext',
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
  environment: NodeJS.ProcessEnv,
  create: boolean,
): NodeJS.ProcessEnv {
  const file = readConfigFile(files, path, create);
  const effective: NodeJS.ProcessEnv = Object.assign(Object.create(null), file.settings);
  for (const [key, value] of Object.entries(environment)) {
    if (value !== undefined) effective[key] = value;
  }
  const legacyPaths = Boolean(environment.DATA_FILE || environment.JOBS_FILE);
  if (file.dataDirectory !== undefined && legacyPaths)
    throw new Error('dataDirectory cannot be combined with DATA_FILE or JOBS_FILE');
  if (!legacyPaths) {
    const directory = files.stateDirectory(file.dataDirectory ?? dirname(resolve(path)));
    effective.DATA_FILE = join(directory, 'deliveries.json');
    effective.JOBS_FILE = join(directory, 'jobs.json');
  }
  return effective;
}

function createConfigService(environment: NodeJS.ProcessEnv, files: FileService) {
  const name = environment.FORGEHANDS_CONFIG_FILE;
  const path = name ? resolve(name) : null;
  if (name !== undefined && !path) throw new Error('FORGEHANDS_CONFIG_FILE must not be empty');
  let effective = path ? configFromFile(files, path, environment, true) : environment;
  const config = loadConfig(effective, console, environment);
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
        const next = configFromFile(files, path, environment, false);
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

export function createForgeHandsServices(env: NodeJS.ProcessEnv = process.env) {
  const snapshot = { ...env };
  const scope = container.createChildContainer();
  scope.register<FileService>(fileService, { useFactory: instanceCachingFactory(createFileService) });
  scope.register(configService, {
    useFactory: instanceCachingFactory((scope) =>
      createConfigService(snapshot, scope.resolve<FileService>(fileService)),
    ),
  });
  const { config, watch } = scope.resolve<ReturnType<typeof createConfigService>>(configService);
  return Object.freeze({ config, files: scope.resolve<FileService>(fileService), watchConfig: watch });
}
