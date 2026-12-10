// @ts-nocheck -- configuration fixtures are deliberately loose.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
const env = (extra = {}) => ({
  FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
  OPENHANDS_API_URL: 'http://openhands:8000/',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  ALLOWED_REPOS: 'owner/hello',
  LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222' } }),
  MERGE_POLICY: JSON.stringify({}),
  FORGE_TOKEN: 'tok',
  FORGE_URL: 'https://forge.example',
  ...extra,
});
test('idle alert setting defaults to two and zero disables', () => {
  assert.equal(loadConfig(env()).idleAlertHours, 2);
  assert.equal(loadConfig(env({ IDLE_ALERT_HOURS: '0' })).idleAlertHours, 0);
  assert.equal(loadConfig(env({ IDLE_ALERT_HOURS: '5' })).idleAlertHours, 5);
  for (const value of ['-1', '1.5', 'abc', '2500000001']) {
    assert.throws(() => loadConfig(env({ IDLE_ALERT_HOURS: value })), /IDLE_ALERT_HOURS/);
  }
});
