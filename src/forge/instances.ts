import { decodeConfigHttpUrl } from '../config-decoders.ts';
import type { Forge, ForgeEndpoint, ForgeKind } from '../types/forge.ts';
import { FORGES } from './index.ts';

/** One forge server as the operator configures it. Secrets are named here, never written here: their values come from the environment. */
export interface ForgeInstanceSpec {
  name: string;
  kind: ForgeKind;
  url: string;
  /** The environment variable that holds this instance's token. */
  tokenEnv: string;
  /** The environment variable that holds this instance's webhook secret. */
  webhookSecretEnv: string;
}

/** An instance with its secrets resolved, ready for the forge factory. */
export interface ForgeInstance extends ForgeInstanceSpec {
  token: string;
  webhookSecret: string;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;

/**
 * Reads the operator's list of forge servers. Every entry is checked here, once, at start: a name, a kind, an address, and the names of
 * two environment variables. A missing or short secret is refused by name, so a typo cannot start a server with no credentials.
 */
export function parseForgeInstances(raw: unknown, env: NodeJS.ProcessEnv): ForgeInstance[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('forges must be a non-empty list of forge servers');
  const seen = new Set<string>();
  const instances = raw.map((entry, index) => {
    const where = 'forges[' + index + ']';
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
      throw new Error(where + ' must be an object');
    const { name, kind, url, tokenEnv, webhookSecretEnv } = entry as Record<string, unknown>;
    if (typeof name !== 'string' || !NAME.test(name))
      throw new Error(where + '.name must be lower case letters, digits and dashes (at most 40), not ' + String(name));
    if (seen.has(name)) throw new Error(where + '.name ' + name + ' is listed twice');
    seen.add(name);
    if (typeof kind !== 'string' || !(FORGES as readonly string[]).includes(kind))
      throw new Error(where + '.kind must be ' + FORGES.join(', ') + ', not ' + String(kind));
    if (typeof url !== 'string') throw new Error(where + '.url must be the address of the server');
    const address = URL.parse(url);
    const local = address?.protocol === 'http:' && address.hostname === '127.0.0.1' && !!address.port;
    if (!address || address.pathname !== '/' || address.search || address.hash || address.username || address.password)
      throw new Error(where + '.url must be a plain server address, without a path, query or credentials');
    if (address.protocol !== 'https:' && !local) throw new Error(where + '.url must use https');
    if (typeof tokenEnv !== 'string' || !ENV_NAME.test(tokenEnv))
      throw new Error(where + '.tokenEnv must name an environment variable');
    if (typeof webhookSecretEnv !== 'string' || !ENV_NAME.test(webhookSecretEnv))
      throw new Error(where + '.webhookSecretEnv must name an environment variable');
    const token = env[tokenEnv] || '';
    if (!token) throw new Error(where + ': the environment variable ' + tokenEnv + ' is not set');
    const webhookSecret = env[webhookSecretEnv] || '';
    if (webhookSecret.length < 16)
      throw new Error(where + ': the environment variable ' + webhookSecretEnv + ' must be at least 16 characters');
    return {
      name,
      kind: kind as ForgeKind,
      url: address.origin,
      tokenEnv,
      webhookSecretEnv,
      token,
      webhookSecret,
    };
  });
  // Each server has its own secret: with one shared value the server that signed a delivery could not be told apart. Refused by name, not value.
  instances.forEach((instance, index) => {
    const first = instances.findIndex((other) => other.webhookSecret === instance.webhookSecret);
    if (first < index)
      throw new Error(
        'forges[' + index + '] and forges[' + first + '] name the same webhook secret value; each server needs its own',
      );
  });
  return instances;
}

/**
 * The forges of the configured instances, by name. The core asks for an instance by name and never holds a global forge; the factory is
 * passed in, so a test can give doubles and the composition root can build each forge with its own access and dry run.
 */
export class ForgeRegistry {
  private readonly forges: Map<string, Forge>;
  readonly instances: readonly ForgeEndpoint[];

  constructor(instances: readonly ForgeEndpoint[], make: (instance: ForgeEndpoint) => Forge) {
    this.instances = instances;
    this.forges = new Map(instances.map((instance) => [instance.name, make(instance)]));
  }

  get(name: string): Forge {
    const forge = this.forges.get(name);
    if (!forge) throw new Error('no forge server named ' + name);
    return forge;
  }

  names(): string[] {
    return [...this.forges.keys()];
  }
}

/**
 * The forge servers the operator configured. A file without a forges list keeps the single server of the flat settings, named default, so
 * an existing install needs no change. Without a URL and token there is no server to name, and the flat settings report that instead.
 */
export function resolveForgeInstances(forges: unknown, env: NodeJS.ProcessEnv): ForgeInstance[] {
  if (forges !== undefined) return parseForgeInstances(forges, env);
  if (!env.FORGE_URL || !env.FORGE_TOKEN) return [];
  const kind = (env.FORGE || 'forgejo').trim().toLowerCase();
  if (!(FORGES as readonly string[]).includes(kind)) throw new Error('FORGE must be a supported forge kind');
  // The flat settings predate the stricter rules for named servers and support internal HTTP and subpath installs.
  const address = decodeConfigHttpUrl(env.FORGE_URL);
  if (!address.ok) throw new Error('FORGE_URL requires a valid HTTP(S) URL without embedded credentials');
  const webhookSecret = env.FORGE_WEBHOOK_SECRET || '';
  if (webhookSecret.length < 16) throw new Error('FORGE_WEBHOOK_SECRET must be at least 16 characters');
  return [
    {
      name: 'default',
      kind: kind as ForgeKind,
      url: address.value.toString().replace(/\/$/, ''),
      tokenEnv: 'FORGE_TOKEN',
      webhookSecretEnv: 'FORGE_WEBHOOK_SECRET',
      token: env.FORGE_TOKEN,
      webhookSecret,
    },
  ];
}
