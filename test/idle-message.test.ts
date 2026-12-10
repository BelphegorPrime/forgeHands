// @ts-nocheck -- configuration fixtures are deliberately loose.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { idleMessage } from '../src/notify/texts.ts';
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

const reasons = { dependencies: 0, files: 1, quota: 0, disk: 0, hourly: 0, concurrency: 0, clone_breaker: 0, could_start: 0, cycle: 0, stuck: 0 };
const blocker = (issue, extra = {}) => ({ repository: 'owner/repo', issue, issue_url: null, pr_url: null, reason: 'waiting', ...extra });
test('idle message lists counts and up to ten blockers', () => {
  const message = idleMessage('en', { reasons, blockers: Array.from({ length: 12 }, (_, i) => blocker(i + 1)) });
  for (const [name, count] of Object.entries(reasons)) assert.match(message.text, new RegExp(`${name}: ${count}`));
  assert.equal((message.text.match(/owner\/repo#\d+/g) || []).length, 10);
  assert.match(message.text, /owner\/repo#10/);
  assert.doesNotMatch(message.text, /owner\/repo#11/);
  assert.equal(message.kind, 'idle');
  const links = idleMessage('en', { reasons, blockers: [blocker(1, { pr_url: 'https://example.test/pr/1' }), blocker(2)] }).text;
  assert.match(links, /https:\/\/example.test\/pr\/1/);
  assert.doesNotMatch(links, /owner\/repo#2: waiting - http/);
  const rejectedIssueUrl = idleMessage('en', {
    reasons,
    blockers: [blocker(3, { issue_url: 'ftp://example.test/issue/3', pr_url: 'https://example.test/pr/3' })],
  }).text;
  assert.match(rejectedIssueUrl, /owner\/repo#3: waiting$/m);
  assert.doesNotMatch(rejectedIssueUrl, /https:\/\/example\.test\/pr\/3/);
  assert.doesNotMatch(rejectedIssueUrl, /ftp:\/\/example\.test\/issue\/3/);
  assert.match(idleMessage('en', { reasons, blockers: [blocker(1, { reason: 'a\u0000b\nc\u0007' })] }).text, /owner\/repo#1: a b c/);
  assert.match(idleMessage('en', { reasons, blockers: [] }).text, /dependencies: 0/);
  assert.match(idleMessage('de', { reasons, blockers: [] }).subject, /Leerlauf/);
});
test('idle is accepted as immediate notification kind', () => {
  assert.doesNotThrow(() => loadConfig(env({ SMTP_HOST: 'mail', SMTP_FROM: 'from@example.org', SMTP_TO: 'to@example.org', NOTIFY_IMMEDIATE: 'idle' })));
  assert.throws(() => loadConfig(env({ SMTP_HOST: 'mail', SMTP_FROM: 'from@example.org', SMTP_TO: 'to@example.org', NOTIFY_IMMEDIATE: 'idel' })), /NOTIFY_IMMEDIATE/);
});
