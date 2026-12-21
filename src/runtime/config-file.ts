import { isAbsolute } from 'node:path';
import { parseDocument, stringify } from 'yaml';
import { isRecord } from '../utils/records.ts';
import { configSections, type SettingKind } from './config-schema.ts';
import type { FileService } from './files.ts';

export type ConfigFile = {
  dataDirectory?: string;
  settings: NodeJS.ProcessEnv;
  /** The top-level forges list as written; parseForgeInstances checks it once the environment is known. */
  forges?: unknown;
  /** openHands.repositoryCredentials as written; it is never an environment setting, so only this trusted file can supply it. */
  repositoryCredentials?: unknown;
  /** The factory_profiles section as written; parseFactoryProfiles checks it against the registered workflow checks. */
  factoryProfiles?: unknown;
};
export type ConfigDocument = Record<string, unknown> & { version: number };
export const CONFIG_VERSION = 1;
type Values = Record<string, unknown>;
type AcceptSeed = (key: string, value: string) => boolean;
const schema: Record<string, Record<string, readonly [string, SettingKind]>> = configSections;

function asEnv(kind: SettingKind, value: unknown): string | undefined {
  if (kind === 'text' && typeof value === 'string') return value;
  if (kind === 'number' && typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (kind === 'flag' && typeof value === 'boolean') return value ? '1' : '0';
  if (kind === 'boolText' && typeof value === 'boolean') return String(value);
  if (kind === 'list' && Array.isArray(value) && value.every((part) => typeof part === 'string' && !part.includes(',')))
    return value.join(',');
  if (
    kind === 'rules' &&
    Array.isArray(value) &&
    value.every((part) => typeof part === 'number' && Number.isInteger(part) && part >= 1 && part <= 4)
  )
    return value.length ? value.join(',') : 'none';
  if (kind === 'object' && isRecord(value)) return JSON.stringify(value);
}

function seedValue(kind: SettingKind, value: string): unknown {
  if (kind === 'text') return value;
  if (kind === 'number' && /^-?(?:\d+|\d*\.\d+)$/.test(value) && Number.isFinite(Number(value))) return Number(value);
  if (kind === 'flag' && /^(?:0|1)$/.test(value)) return value === '1';
  if (kind === 'boolText' && /^(?:true|false)$/.test(value)) return value === 'true';
  if (kind === 'list')
    return value
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
  if (kind === 'rules') {
    if (value === 'none') return [];
    if (/^[1-4](,[1-4])*$/.test(value)) return value.split(',').map(Number);
  }
  if (kind === 'object') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (isRecord(parsed)) return parsed;
    } catch {
      /* The legacy validator reports invalid env values at startup. */
    }
  }
}

export function initialConfig(env: Readonly<NodeJS.ProcessEnv>, accept: AcceptSeed): ConfigDocument {
  const shape: ConfigDocument = { version: 1 };
  const safeDefaults: Record<string, unknown> = {
    FORGE: 'forgejo',
    HOST: '0.0.0.0',
    PORT: 8080,
    STATUS_PUBLIC: false,
    MAX_CONCURRENT: 4,
    MAX_CONCURRENT_PER_TIER: 2,
    MAX_RUNS_PER_HOUR: 30,
    RUN_HISTORY: false,
    RUN_HISTORY_TICKET_SNAPSHOT: false,
    RUN_HISTORY_PARENT_CONTEXT: false,
    RUN_HISTORY_DAYS: 90,
  };
  for (const [section, properties] of Object.entries(schema)) {
    const group: Values = {};
    for (const [property, [envName, kind]] of Object.entries(properties)) {
      const value = env[envName];
      // If an explicit legacy value cannot be copied losslessly or safely, leave it in env.
      const candidate =
        value === undefined ? safeDefaults[envName] : accept(envName, value) ? seedValue(kind, value) : undefined;
      // Preserve exact legacy semantics rather than normalizing values the old parser might reject.
      if (
        candidate !== undefined &&
        (value === undefined || kind === 'object' || kind === 'list' || asEnv(kind, candidate) === value)
      )
        group[property] = candidate;
    }
    if (Object.keys(group).length > 0) shape[section] = group;
  }
  return shape;
}

export function writeConfigDocument(document: ConfigDocument): string {
  return (
    '# ForgeHands settings. Credentials stay in the environment.\n' +
    stringify(document, { aliasDuplicateObjects: false })
  );
}

export function parseConfigDocument(text: string): ConfigDocument {
  let raw: unknown;
  try {
    const document = parseDocument(text, { version: '1.2', schema: 'core', uniqueKeys: true });
    if (document.errors.length || document.warnings.length) throw new Error();
    raw = document.toJS({ maxAliasCount: 0 });
  } catch {
    // The parser can quote input, including a mistakenly pasted credential.
    throw new Error(
      'FORGEHANDS_CONFIG_FILE must contain one valid YAML document without duplicate keys, aliases or custom tags',
    );
  }
  if (!isRecord(raw) || typeof raw.version !== 'number' || !Number.isSafeInteger(raw.version) || raw.version < 1)
    throw new Error('FORGEHANDS_CONFIG_FILE requires version: 1 or a later supported integer schema version');
  return { ...raw, version: raw.version };
}

export function decodeConfigDocument(raw: ConfigDocument): ConfigFile {
  if (raw.version !== CONFIG_VERSION) throw new Error('FORGEHANDS_CONFIG_FILE requires version: ' + CONFIG_VERSION);
  let dataDirectory: string | undefined;
  let forges: unknown;
  let repositoryCredentials: unknown;
  let factoryProfiles: unknown;
  const settings: NodeJS.ProcessEnv = Object.create(null);
  for (const [section, group] of Object.entries(raw)) {
    if (section === 'version') continue;
    // A list cannot be flattened into one environment variable, so the forge servers are read as a list of their own.
    if (section === 'forges') {
      if (!Array.isArray(group)) throw new Error('forges must be a list of forge servers');
      forges = group;
      continue;
    }
    // Factory profiles are operator policy with lists inside, so they are read as a whole and checked by their own parser.
    if (section === 'factory_profiles') {
      factoryProfiles = group;
      continue;
    }
    if (!Object.hasOwn(schema, section) || !isRecord(group))
      throw new Error('FORGEHANDS_CONFIG_FILE contains an unsupported section or an invalid section value');
    const properties = schema[section]!;
    for (const [property, value] of Object.entries(group)) {
      // The policy is decoded by its own parser. It has no environment name, so an environment value can never supply it.
      if (section === 'openHands' && property === 'repositoryCredentials') {
        repositoryCredentials = value;
        continue;
      }
      if (section === 'storage' && property === 'directory') {
        if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0'))
          throw new Error('storage.directory must be an absolute path');
        dataDirectory = value;
        continue;
      }
      if (!Object.hasOwn(properties, property))
        throw new Error(
          'FORGEHANDS_CONFIG_FILE contains an unsupported setting; keep credentials and legacy path overrides in env',
        );
      const [envName, kind] = properties[property]!;
      const encoded = asEnv(kind, value);
      if (encoded === undefined) throw new Error(section + '.' + property + ' has an unsupported value type');
      settings[envName] = encoded;
    }
  }
  return { dataDirectory, settings, forges, repositoryCredentials, factoryProfiles };
}

export function readConfigFile(files: FileService, path: string): ConfigFile {
  return decodeConfigDocument(parseConfigDocument(files.readConfigText(path)));
}
