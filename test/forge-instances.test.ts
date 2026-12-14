import assert from 'node:assert/strict';
import test from 'node:test';
import { ForgeRegistry, parseForgeInstances } from '../src/forge/instances.ts';
import type { Forge } from '../src/types/forge.ts';

const env = {
  FORGE_A_TOKEN: 'token-for-a',
  FORGE_A_SECRET: 'secret-for-a-0123',
  FORGE_B_TOKEN: 'token-for-b',
  FORGE_B_SECRET: 'secret-for-b-0123',
};
const spec = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  kind: 'forgejo',
  url: 'https://' + name + '.example',
  tokenEnv: 'FORGE_A_TOKEN',
  webhookSecretEnv: 'FORGE_A_SECRET',
  ...extra,
});

test('the instance list resolves each secret from its named environment variable and keeps the secret values out of the spec', () => {
  const [a, b] = parseForgeInstances(
    [spec('alpha'), spec('beta', { kind: 'gitea', tokenEnv: 'FORGE_B_TOKEN', webhookSecretEnv: 'FORGE_B_SECRET' })],
    env,
  );
  assert.equal(a.token, 'token-for-a');
  assert.equal(a.webhookSecret, 'secret-for-a-0123');
  assert.equal(b.kind, 'gitea');
  assert.equal(b.token, 'token-for-b');
  assert.equal(JSON.stringify({ tokenEnv: a.tokenEnv }).includes('token-for-a'), false);
});

test('an instance list with a missing, duplicate or unknown entry is refused with the field named', () => {
  assert.throws(() => parseForgeInstances([], env), /non-empty list/);
  assert.throws(() => parseForgeInstances([spec('Alpha')], env), /forges\[0\]\.name/);
  assert.throws(() => parseForgeInstances([spec('alpha'), spec('alpha')], env), /listed twice/);
  assert.throws(() => parseForgeInstances([spec('alpha', { kind: 'svn' })], env), /forges\[0\]\.kind must be/);
});

test('an address with a path, credentials or no https is refused', () => {
  assert.throws(
    () => parseForgeInstances([spec('alpha', { url: 'https://x.example/forge' })], env),
    /plain server address/,
  );
  assert.throws(
    () => parseForgeInstances([spec('alpha', { url: 'https://u:p@x.example' })], env),
    /plain server address/,
  );
  assert.throws(() => parseForgeInstances([spec('alpha', { url: 'http://x.example' })], env), /must use https/);
  assert.equal(
    parseForgeInstances([spec('alpha', { url: 'http://127.0.0.1:3000' })], env)[0].url,
    'http://127.0.0.1:3000',
  );
});

test('a missing token or a short webhook secret is refused by the variable it comes from', () => {
  assert.throws(
    () => parseForgeInstances([spec('alpha', { tokenEnv: 'NOT_SET_TOKEN' })], env),
    /NOT_SET_TOKEN is not set/,
  );
  assert.throws(
    () =>
      parseForgeInstances([spec('alpha', { webhookSecretEnv: 'FORGE_B_TOKEN' })], { ...env, FORGE_B_TOKEN: 'short' }),
    /must be at least 16 characters/,
  );
});

test('the registry gives each instance its own forge and refuses a name it does not know', () => {
  const instances = parseForgeInstances(
    [spec('alpha'), spec('beta', { tokenEnv: 'FORGE_B_TOKEN', webhookSecretEnv: 'FORGE_B_SECRET' })],
    env,
  );
  const made: string[] = [];
  const registry = new ForgeRegistry(instances, (instance) => {
    made.push(instance.name);
    return { kind: instance.kind, name: instance.name } as unknown as Forge;
  });
  assert.deepEqual(made, ['alpha', 'beta']);
  assert.deepEqual(registry.names(), ['alpha', 'beta']);
  assert.equal((registry.get('beta') as unknown as { name: string }).name, 'beta');
  assert.throws(() => registry.get('gamma'), /no forge server named gamma/);
});
