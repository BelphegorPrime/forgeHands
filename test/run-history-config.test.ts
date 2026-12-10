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

test('webhook mode ignores malformed run history settings without exposing them', () => {
  const config = loadConfig({
    ...common,
    OPENHANDS_WEBHOOK_URL: 'http://openhands:8000/v1/events/org/forgehands',
    OPENHANDS_WEBHOOK_SECRET: 'openhands-test-secret-long-enough',
    RUN_HISTORY: 'true',
    RUN_HISTORY_DAYS: 'bogus',
  });
  assert.equal(config.mode, 'webhook');
  assert.equal(Object.hasOwn(config, 'runHistory'), false);
  assert.equal(Object.hasOwn(config, 'runHistoryDays'), false);
});

test('direct-mode run history retention defaults to 90 and accepts both endpoints', () => {
  for (const [value, expected] of [
    [undefined, 90],
    ['30', 30],
    ['1', 1],
    ['3650', 3650],
  ] as const) {
    const config = loadConfig(env({ RUN_HISTORY: '1', ...(value === undefined ? {} : { RUN_HISTORY_DAYS: value }) }));
    assert.equal(config.mode, 'direct');
    assert.equal(config.runHistoryDays, expected);
  }
});

test('direct mode validates retention even when run history is off', () => {
  for (const value of ['', '-0', '-1', '1.5', '3651', 'text', ' 90 ', '1e2', '0x10', '90\n', '9'.repeat(400)]) {
    assert.throws(() => loadConfig(env({ RUN_HISTORY: '0', RUN_HISTORY_DAYS: value })), /RUN_HISTORY_DAYS/);
  }
});

test('run history and conversation deletion use independent durations', () => {
  const config = loadConfig(
    env({
      RUN_HISTORY: '0',
      RUN_HISTORY_DAYS: '30',
      DELETE_AFTER_DAYS: '7',
      DELETE_FAILED_AFTER_DAYS: '14',
    }),
  );
  assert.equal(config.mode, 'direct');
  assert.equal(config.runHistory, false);
  assert.equal(config.runHistoryDays, 30);
  assert.equal(config.deleteAfterDays, 7);
  assert.equal(config.deleteFailedAfterDays, 14);
});

test('zero means unlimited retention independently of the capture switch', () => {
  for (const capture of ['0', '1']) {
    const config = loadConfig(env({ RUN_HISTORY: capture, RUN_HISTORY_DAYS: '0' }));
    assert.equal(config.mode, 'direct');
    assert.equal(config.runHistory, capture === '1');
    assert.equal(config.runHistoryDays, 0);
  }
});
