import { initialConfig } from '../config-file.ts';
import { configSections } from '../config-schema.ts';
import type { EnvironmentService } from '../environment.ts';
import { MigrationStep } from './step.ts';

const secretNames = [
  'FORGE_WEBHOOK_SECRET',
  'OPENHANDS_WEBHOOK_SECRET',
  'FORGE_TOKEN',
  'OPENHANDS_API_KEY',
  'STATUS_TOKEN',
  'CONTROL_TOKEN',
  'PRIORITY_CONTROL_FORGE_TOKEN',
  'EPIC_REVIEWER_METADATA_TOKEN',
  'SMTP_PASSWORD',
  'SMTP_USER',
  'NOTIFY_WEBHOOK_AUTH',
];

function configuredSecrets(env: Readonly<NodeJS.ProcessEnv>): Set<string> {
  const names = new Set(secretNames);
  for (const raw of (env.AGENT_SECRETS || '').split(',')) {
    const name = raw.trim();
    // These are explicit URL aliases, not credentials.
    if (name && name !== 'FORGE_URL' && name !== 'FORGEJO_URL') names.add(name);
  }
  try {
    const reviewers = JSON.parse(env.EPIC_REVIEWERS || '{}') as Record<string, { key_secret?: string }> | null;
    for (const reviewer of Object.values(reviewers ?? {})) {
      if (typeof reviewer?.key_secret === 'string') names.add(reviewer.key_secret);
    }
  } catch {
    // Invalid route config will be diagnosed by the normal startup validator.
  }
  return names;
}

function credentialsInAddress(key: string, value: string): boolean {
  if (!/(?:_URL|_ENDPOINT)$/.test(key) || !value) return false;
  try {
    const url = new URL(value);
    return Boolean(url.username || url.password || url.search || url.hash);
  } catch {
    // Keep an invalid endpoint in the environment so startup can report it without persisting it.
    return true;
  }
}

const mappedNames = new Set<string>(
  Object.values(configSections).flatMap((fields) => Object.values(fields).map(([name]) => name)),
);

/** Version zero is the absent file, not an earlier on-disk ForgeHands format. */
export class ConfigFilesV1 extends MigrationStep {
  readonly id = '1-to-config-files';
  readonly date = '2026-12-14';
  readonly fromVersion = 0;
  readonly toVersion = 1;

  apply(current: Parameters<MigrationStep['apply']>[0], source: EnvironmentService) {
    if (current !== null) throw new Error('the v1 bootstrap step only accepts a missing config file');
    const env = source.values;
    const secretKeys = configuredSecrets(env);
    const secretValues = [...secretKeys].map((key) => env[key]).filter((x): x is string => Boolean(x));
    const eligible = new Set(
      Object.entries(env)
        .filter(
          ([key, value]) =>
            typeof value === 'string' &&
            mappedNames.has(key) &&
            !secretKeys.has(key) &&
            !credentialsInAddress(key, value) &&
            !secretValues.some((secret) => value === secret || (secret.length >= 8 && value.includes(secret))),
        )
        .map(([key]) => key),
    );
    // No relevant env means defaults only. Keep the original presence information so an
    // explicit value held back from import remains an env fallback, not a seeded default.
    return initialConfig(env, (key) => eligible.has(key));
  }
}
