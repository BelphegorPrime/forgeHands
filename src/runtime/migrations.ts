import {
  CONFIG_VERSION,
  type ConfigDocument,
  decodeConfigDocument,
  parseConfigDocument,
  writeConfigDocument,
} from './config-file.ts';
import type { EnvironmentService } from './environment.ts';
import { ConfigFileMissing, type FileService } from './files.ts';
import { ConfigFilesV1 } from './migrations/1-to-config-files.ts';
import type { MigrationStep } from './migrations/step.ts';

// Register supported steps explicitly rather than executing arbitrary scripts from the mounted volume.
const productionSteps = [new ConfigFilesV1()];

export function planConfigMigration(
  source: ConfigDocument | null,
  environment: EnvironmentService,
  steps: readonly MigrationStep[],
  target: number,
) {
  const versions = new Map<number, MigrationStep>();
  const ids = new Set<string>();
  for (const step of steps) {
    if (
      !Number.isSafeInteger(step.fromVersion) ||
      step.fromVersion < 0 ||
      !Number.isSafeInteger(step.toVersion) ||
      step.toVersion !== step.fromVersion + 1 ||
      !step.id ||
      !/^\d{4}-\d{2}-\d{2}$/.test(step.date) ||
      versions.has(step.fromVersion) ||
      ids.has(step.id)
    )
      throw new Error('invalid or duplicate ForgeHands configuration migration step');
    ids.add(step.id);
    versions.set(step.fromVersion, step);
  }

  let version = source?.version ?? 0;
  if (version > target)
    throw new Error('FORGEHANDS_CONFIG_FILE requires version: ' + target + '; newer schemas cannot be downgraded');
  let document = source ? structuredClone(source) : null;
  const applied: string[] = [];
  while (version < target) {
    const step = versions.get(version);
    if (!step) throw new Error('missing ForgeHands configuration migration from version ' + version);
    document = step.apply(document, environment);
    if (document.version !== step.toVersion)
      throw new Error('ForgeHands configuration migration returned the wrong version');
    applied.push(step.id);
    version = document.version;
  }
  if (!document) throw new Error('missing ForgeHands configuration document');
  return { document, applied };
}

export function createMigrationService(source: EnvironmentService, files: FileService) {
  function load(path: string) {
    let previous: string;
    try {
      previous = files.readConfigText(path);
    } catch (error) {
      if (!(error instanceof ConfigFileMissing)) throw error;
      const { document } = planConfigMigration(null, source, productionSteps, CONFIG_VERSION);
      // The file service publishes only if absent, then reads the actual winner.
      previous = files.readConfigText(path, writeConfigDocument(document));
    }
    const before = parseConfigDocument(previous);
    const { document, applied } = planConfigMigration(before, source, productionSteps, CONFIG_VERSION);
    const file = decodeConfigDocument(document);
    return {
      file,
      // Delay any upgrade of an existing document until the full app config has been validated.
      commit: () => {
        if (applied.length > 0) files.replaceMigratedConfig(path, previous, writeConfigDocument(document));
      },
    };
  }
  return { load };
}
