import type { ConfigDocument } from '../config-file.ts';
import type { EnvironmentService } from '../environment.ts';

/** Pure, one-version-at-a-time migration. Only the service is allowed to write the resulting document. */
export abstract class MigrationStep {
  abstract readonly id: string;
  abstract readonly date: string;
  abstract readonly fromVersion: number;
  abstract readonly toVersion: number;
  abstract apply(current: ConfigDocument | null, env: EnvironmentService): ConfigDocument;
}
