import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';

const common = {
  FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
  ALLOWED_REPOS: 'owner/hello',
};

const env = (extra: Record<string, string> = {}) => ({
  ...common,
  OPENHANDS_API_URL: 'http://openhands:8000/',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  LABEL_ROUTES: JSON.stringify({
    'ai:ready': { profile: '22222222-2222-4222-8222-222222222222', tier: 'free' },
  }),
  ...extra,
});

test('direct-mode run history is opt-in and off by default', () => {
  for (const [value, expected] of [
    [undefined, false],
    ['0', false],
    ['1', true],
  ] as const) {
    const config = loadConfig(env(value === undefined ? {} : { RUN_HISTORY: value }));
    assert.equal(config.mode, 'direct');
    assert.equal(config.runHistory, expected);
  }
});

test('direct mode rejects malformed RUN_HISTORY values', () => {
  for (const value of ['', 'true', ' 1 '])
    assert.throws(() => loadConfig(env({ RUN_HISTORY: value })), /RUN_HISTORY must be 1 or 0/);
});

test('webhook mode ignores malformed RUN_HISTORY without exposing the setting', () => {
  const config = loadConfig({
    ...common,
    OPENHANDS_WEBHOOK_URL: 'http://openhands:8000/v1/events/org/forgehands',
    OPENHANDS_WEBHOOK_SECRET: 'openhands-test-secret-long-enough',
    RUN_HISTORY: 'true',
  });
  assert.equal(config.mode, 'webhook');
  assert.equal(Object.hasOwn(config, 'runHistory'), false);
});
