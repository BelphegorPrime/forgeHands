import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../../src/config.ts';
import { env, repo, WORKER } from '../helpers/direct.ts';

const releaseRoutes = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    'ai:ready': { profile: WORKER, tier: 'free' },
    'ai:release': { profile: WORKER, tier: 'strong', on: 'release', ...extra },
  });

const releaseEnv = (extra: Record<string, string | undefined> = {}) =>
  env({
    LABEL_ROUTES: releaseRoutes(),
    HUMAN_LOGIN: 'marcel',
    RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
    ...extra,
  });

function directConfig(extra: Record<string, string | undefined> = {}) {
  const config = loadConfig(env(extra));
  assert.equal(config.mode, 'direct');
  return config as Extract<typeof config, { mode: 'direct' }>;
}

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  return '';
}

test('the default release senders are only the normalized HUMAN_LOGIN', () => {
  const config = directConfig({
    LABEL_ROUTES: releaseRoutes(),
    HUMAN_LOGIN: ' @Marcel ',
    RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
  });
  assert.deepEqual([...config.releaseAllowedSenders], ['marcel']);
  assert.equal(config.routes.get('ai:release')?.kind, 'release');
});

test('any label may name a release route', () => {
  const config = directConfig({
    LABEL_ROUTES: JSON.stringify({
      'ai:ready': { profile: WORKER },
      'ship-it': { profile: WORKER, on: 'release' },
    }),
    HUMAN_LOGIN: 'marcel',
    RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
  });
  assert.equal(config.routes.get('ship-it')?.kind, 'release');
});

test('explicit release senders are normalized, deduplicated, and keep HUMAN_LOGIN', () => {
  const config = directConfig({
    LABEL_ROUTES: releaseRoutes(),
    HUMAN_LOGIN: '@Marcel',
    RELEASE_ALLOWED_SENDERS: ' @Alice , , bob, @ALICE, marcel , ',
    RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
  });
  assert.deepEqual([...config.releaseAllowedSenders].sort(), ['alice', 'bob', 'marcel']);
});

test('ALLOWED_SENDERS does not leak into the release senders', () => {
  const config = directConfig({
    LABEL_ROUTES: releaseRoutes(),
    HUMAN_LOGIN: 'marcel',
    ALLOWED_SENDERS: 'someoneelse',
    RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
  });
  assert.deepEqual([...config.releaseAllowedSenders], ['marcel']);
  assert.deepEqual([...(config.allowedSenders ?? [])], ['someoneelse']);
});

test('an invalid release sender throws without echoing the value', () => {
  const message = messageOf(() =>
    loadConfig(
      env({
        HUMAN_LOGIN: 'marcel',
        RELEASE_ALLOWED_SENDERS: 'not a login secret-9',
      }),
    ),
  );
  assert.match(message, /RELEASE_ALLOWED_SENDERS has an invalid login/);
  assert.ok(!message.includes('secret-9'));
  assert.ok(!message.includes('not a login'));
});

test('a bare at-sign release sender throws without echoing the value', () => {
  const message = messageOf(() => loadConfig(env({ RELEASE_ALLOWED_SENDERS: 'alice, @ , bob' })));
  assert.equal(message, 'RELEASE_ALLOWED_SENDERS has an invalid login');
});

test('RELEASE_ALLOWED_SENDERS is validated even without a release route', () => {
  assert.throws(
    () => loadConfig(env({ RELEASE_ALLOWED_SENDERS: 'bad login!' })),
    /RELEASE_ALLOWED_SENDERS has an invalid login/,
  );
});

test('a release route with escalate_to throws the escalate_to error', () => {
  assert.throws(
    () =>
      loadConfig(
        env({
          LABEL_ROUTES: releaseRoutes({ escalate_to: 'ai:ready' }),
          HUMAN_LOGIN: 'marcel',
          RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
        }),
      ),
    /escalate_to only applies/,
  );
});

test('a release route may name a fallback route without a fallback of its own', () => {
  const config = directConfig({
    LABEL_ROUTES: releaseRoutes({ fallback_to: 'ai:ready' }),
    HUMAN_LOGIN: 'marcel',
    RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
  });
  const route = config.routes.get('ai:release');
  assert.equal(route?.kind, 'release');
  assert.equal(route?.fallbackTo, 'ai:ready');
});

test('a release route in non-direct mode is rejected before the relay branch', () => {
  assert.throws(
    () =>
      loadConfig(
        env({
          OPENHANDS_API_URL: undefined,
          OPENHANDS_API_KEY: undefined,
          OPENHANDS_WEBHOOK_SECRET: 'openhands-test-secret-long-enough',
          OPENHANDS_WEBHOOK_URL: 'http://127.0.0.1:9999/v1/events/org/forgehands',
          LABEL_ROUTES: releaseRoutes(),
          HUMAN_LOGIN: 'marcel',
          RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
        }),
      ),
    /release route needs direct mode \(OPENHANDS_API_URL\)/,
  );
});

test('a malformed LABEL_ROUTES is ignored by the non-direct release peek', () => {
  const config = loadConfig(
    env({
      OPENHANDS_API_URL: undefined,
      OPENHANDS_API_KEY: undefined,
      OPENHANDS_WEBHOOK_SECRET: 'openhands-test-secret-long-enough',
      OPENHANDS_WEBHOOK_URL: 'http://127.0.0.1:9999/v1/events/org/forgehands',
      LABEL_ROUTES: 'not json',
    }),
  );
  assert.equal(config.mode, 'webhook');
});

test('a release route without any authorized sender is rejected', () => {
  assert.throws(
    () =>
      loadConfig(
        env({
          LABEL_ROUTES: releaseRoutes(),
          RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
        }),
      ),
    /release route needs at least one authorized sender/,
  );
});

test('a release route without release repositories is rejected', () => {
  assert.throws(
    () =>
      loadConfig(
        env({
          LABEL_ROUTES: releaseRoutes(),
          HUMAN_LOGIN: 'marcel',
        }),
      ),
    /release route needs RELEASE_REPOS/,
  );
});

test('a release route without a usable forge transport is rejected', () => {
  assert.throws(
    () =>
      loadConfig(
        releaseEnv({
          FORGE_TOKEN: '',
          AGENT_SECRETS: '',
        }),
      ),
    /release route needs a forge transport \(FORGE_URL and FORGE_TOKEN\)/,
  );
});

test('config without release routes loads as before', () => {
  const config = directConfig({});
  assert.equal(config.routes.get('ai:ready')?.kind, 'issue');
  assert.equal(config.releaseAllowedSenders.size, 0);
  assert.equal(config.releaseRepos.size, 0);
});

test('relay mode does not validate legacy HUMAN_LOGIN without release routes', () => {
  const config = loadConfig({
    FORGE_WEBHOOK_SECRET: 'x'.repeat(24),
    OPENHANDS_WEBHOOK_SECRET: 'x'.repeat(24),
    OPENHANDS_WEBHOOK_URL: 'https://example.com',
    ALLOWED_REPOS: 'a/b',
    HUMAN_LOGIN: 'not a login',
  });
  assert.equal(config.mode, 'webhook');
});
