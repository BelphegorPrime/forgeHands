import { fileSettings } from './config-file.ts';
import type { EnvironmentService } from './environment.ts';

const v1Defaults: Record<string, string | number | boolean> = {
  FORGE: 'forgejo',
  HOST: '0.0.0.0',
  PORT: 8080,
  STATUS_PUBLIC: false,
};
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

/** First migration: seed a missing v1 file from existing ordinary settings. No existing file is rewritten. */
export function createMigrationService(source: EnvironmentService) {
  function configV1(): string {
    const env = source.values;
    const secretKeys = configuredSecrets(env);
    const secretValues = [...secretKeys].map((key) => env[key]).filter((x): x is string => Boolean(x));
    const settings = { ...v1Defaults };
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined || !fileSettings.has(key)) continue;
      if (
        secretKeys.has(key) ||
        credentialsInAddress(key, value) ||
        secretValues.some((secret) => value === secret || (secret.length >= 8 && value.includes(secret)))
      ) {
        // If a non-secret setting doubles as a secret source, keep the original value as an env fallback.
        delete settings[key];
        continue;
      }
      settings[key] = value;
    }
    return JSON.stringify({ version: 1, settings }, null, 2) + '\n';
  }
  return { configV1 };
}
