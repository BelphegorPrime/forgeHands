import { dirname, join, resolve } from 'node:path';
import { container, instanceCachingFactory } from 'tsyringe';
import { loadConfig } from '../config.ts';
import type { Config } from '../types.ts';
import { readConfigFile } from './config-file.ts';
import { createStateFiles, type StateFiles, stateDirectory } from './files.ts';

const configService = Symbol('forgehands.config');
const fileService = Symbol('forgehands.state-files');

export function createForgeHandsServices(env: NodeJS.ProcessEnv = process.env) {
  const snapshot = { ...env };
  const scope = container.createChildContainer();
  scope.register<StateFiles>(fileService, { useFactory: instanceCachingFactory(createStateFiles) });
  scope.register<Config>(configService, {
    useFactory: instanceCachingFactory(() => {
      const configFile = snapshot.FORGEHANDS_CONFIG_FILE;
      if (configFile === undefined) return loadConfig(snapshot);
      const file = readConfigFile(configFile);
      const effective: NodeJS.ProcessEnv = Object.assign(Object.create(null), file.settings);
      for (const [key, value] of Object.entries(snapshot)) {
        if (value !== undefined) effective[key] = value;
      }
      const legacyPaths = Boolean(snapshot.DATA_FILE || snapshot.JOBS_FILE);
      if (file.dataDirectory !== undefined && legacyPaths)
        throw new Error('dataDirectory cannot be combined with DATA_FILE or JOBS_FILE');
      if (!legacyPaths) {
        const directory = stateDirectory(file.dataDirectory ?? dirname(resolve(configFile)));
        effective.DATA_FILE = join(directory, 'deliveries.json');
        effective.JOBS_FILE = join(directory, 'jobs.json');
      }
      return loadConfig(effective, console, snapshot);
    }),
  });
  return Object.freeze({ config: scope.resolve<Config>(configService), files: scope.resolve<StateFiles>(fileService) });
}
