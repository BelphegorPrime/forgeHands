import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { SERVER_SECRET_NAMES } from '#src/runtime/config/server-secrets.js';

const env = {
  FORGE_WEBHOOK_SECRET: 'synthetic-forge-webhook',
  ALLOWED_REPOS: 'owner/repo',
  FORGE_URL: 'http://forge.test',
  FORGE_TOKEN: 'synthetic-forge-token',
  OPENHANDS_API_URL: 'http://agent.test',
  OPENHANDS_API_KEY: 'synthetic-openhands-key',
  LABEL_ROUTES: '{"ai:ready":{"profile":"22222222-2222-4222-8222-222222222222"}}',
};

test('AGENT_SECRETS refuses every server secret name and the start stops with the name', () => {
  assert.ok(SERVER_SECRET_NAMES.includes('CONTROL_TOKEN'));
  for (const name of SERVER_SECRET_NAMES) {
    // The value sits in the secret environment only: a removed name such as FORGEJO_WEBHOOK_SECRET would otherwise stop the start first.
    const secretEnv = { ...env, [name]: 'synthetic-value-of-some-length' };
    assert.throws(
      () => loadConfig({ ...env, AGENT_SECRETS: name }, console, secretEnv),
      (error: unknown) =>
        error instanceof Error &&
        error.message.startsWith('AGENT_SECRETS must not name ' + name + ':') &&
        !error.message.includes('synthetic-value'),
      name,
    );
  }
});

test('AGENT_SECRETS refuses a server secret listed among other names', () => {
  assert.throws(
    () =>
      loadConfig({
        ...env,
        AGENT_SECRETS: 'FORGE_TOKEN, CUSTOM_TOKEN ,STATUS_TOKEN',
        CUSTOM_TOKEN: 'synthetic-custom-value',
        STATUS_TOKEN: 'synthetic-status-token-value',
      }),
    /AGENT_SECRETS must not name STATUS_TOKEN/,
  );
});

test('AGENT_SECRETS still hands over the forge token and a custom secret', () => {
  const config = loadConfig({
    ...env,
    AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL,CUSTOM_TOKEN',
    CUSTOM_TOKEN: 'synthetic-custom-value',
  });
  assert.deepEqual(config.agentSecrets, {
    FORGEJO_TOKEN: 'synthetic-forge-token',
    FORGEJO_URL: 'http://forge.test',
    CUSTOM_TOKEN: 'synthetic-custom-value',
  });
});
