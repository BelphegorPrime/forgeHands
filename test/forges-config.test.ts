import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveForgeInstances } from '../src/forge/instances.ts';
import { decodeConfigDocument, parseConfigDocument } from '../src/runtime/config-file.ts';

const secret = 'w'.repeat(24);
const env = {
  FORGE_URL: 'https://git.example',
  FORGE_TOKEN: 'token-one',
  FORGE_WEBHOOK_SECRET: secret,
  FORGE_B_TOKEN: 'token-two',
  FORGE_B_SECRET: 'x'.repeat(24),
};

test('a config file without a forges list keeps the flat forge settings as one server named default', () => {
  const [only] = resolveForgeInstances(undefined, env);
  assert.equal(only?.name, 'default');
  assert.equal(only?.kind, 'forgejo');
  assert.equal(only?.url, 'https://git.example');
  assert.equal(only?.token, 'token-one');
  assert.equal(only?.webhookSecret, secret);
  assert.deepEqual(resolveForgeInstances(undefined, { FORGE_URL: 'https://git.example' }), []);
});

test('a forges list in the config file is read as a list and each server names its own secrets', () => {
  const file = decodeConfigDocument(
    parseConfigDocument(
      [
        'version: 1',
        'forges:',
        '  - name: alpha',
        '    kind: forgejo',
        '    url: https://alpha.example',
        '    tokenEnv: FORGE_TOKEN',
        '    webhookSecretEnv: FORGE_WEBHOOK_SECRET',
        '  - name: beta',
        '    kind: gitea',
        '    url: https://beta.example',
        '    tokenEnv: FORGE_B_TOKEN',
        '    webhookSecretEnv: FORGE_B_SECRET',
        '',
      ].join('\n'),
    ),
  );
  assert.deepEqual(Object.keys(file.settings), []);
  const [alpha, beta] = resolveForgeInstances(file.forges, env);
  assert.deepEqual(
    [alpha?.name, alpha?.token, beta?.name, beta?.kind, beta?.token],
    ['alpha', 'token-one', 'beta', 'gitea', 'token-two'],
  );
});

test('a forges entry that is not a list stops the config before any server is built', () => {
  assert.throws(() => decodeConfigDocument(parseConfigDocument('version: 1\nforges:\n  name: alpha\n')), {
    message: 'forges must be a list of forge servers',
  });
});

test('a forges entry with an unknown kind is refused by name at start', () => {
  const file = decodeConfigDocument(
    parseConfigDocument(
      'version: 1\nforges:\n  - name: alpha\n    kind: bitbucket\n    url: https://alpha.example\n    tokenEnv: FORGE_TOKEN\n    webhookSecretEnv: FORGE_WEBHOOK_SECRET\n',
    ),
  );
  assert.throws(() => resolveForgeInstances(file.forges, env), { message: /forges\[0\]\.kind must be/ });
});
