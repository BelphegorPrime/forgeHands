// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { LedgerSync } from '../src/agent/ledger-sync.ts';
import { JobStore } from '../src/store/jobs.ts';

const WORKER = '22222222-2222-4222-8222-222222222222';
const repo = 'owner/hello';
const quiet = { error() {} };

function envFor(extra = {}) {
  return {
    FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
    OPENHANDS_API_URL: 'http://openhands:8000/',
    OPENHANDS_API_KEY: 'k'.repeat(24),
    ALLOWED_REPOS: repo,
    LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: WORKER, tier: 'free' } }),
    FORGE_TOKEN: 'tok',
    FORGE_URL: 'https://forge.example',
    ...extra,
  };
}

test('LEDGER_SYNC_HOURS is the hour step of the cron schedule 0 */N * * *; 0 switches the sync off', () => {
  assert.equal(loadConfig(envFor()).ledgerSyncSchedule, '0 */6 * * *');
  assert.equal(loadConfig(envFor({ LEDGER_SYNC_HOURS: '7' })).ledgerSyncSchedule, '0 */7 * * *');
  assert.equal(loadConfig(envFor({ LEDGER_SYNC_HOURS: '23' })).ledgerSyncSchedule, '0 */23 * * *');
  assert.equal(loadConfig(envFor({ LEDGER_SYNC_HOURS: '0' })).ledgerSyncSchedule, null);
  assert.equal(loadConfig(envFor({ LEDGER_SYNC_HOURS: '7' })).ledgerSyncHours, 7);
});

test('a LEDGER_SYNC_HOURS that is not a whole number from 0 to 23 is refused at start', () => {
  const message = 'LEDGER_SYNC_HOURS must be a whole number from 0 to 23 (the hour step of 0 */N * * *)';
  for (const value of ['24', '720', '1.5', '-1', 'six']) {
    assert.throws(() => loadConfig(envFor({ LEDGER_SYNC_HOURS: value })), { message }, value);
  }
});

test('the ledger sync runs only on its cron time, in TZ: every 6 hours from midnight', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'forgehands-sync-cron-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const config = loadConfig(envFor({ LEDGER_SYNC_HOURS: '6', TZ: 'UTC', DATA_FILE: join(base, 'd.json') }));
  const jobs = new JobStore(join(base, 'jobs.json'));
  await jobs.load();
  jobs.add({
    key: repo + '#1:ai:ready',
    label: 'ai:ready',
    status: 'done',
    created: Date.parse('2026-11-17T00:00:00Z'),
    finished: Date.parse('2026-11-17T00:00:00Z'),
    event: { repository: { full_name: repo }, issue: { number: 1 } },
  });
  const reads = [];
  const forge = {
    async getIssue(_repository, number) {
      reads.push(number);
      return { state: 'open' };
    },
    async getPull() {
      return { state: 'open', merged: false };
    },
  };
  let now = Date.parse('2026-11-18T00:00:00Z');
  const sync = new LedgerSync(
    config,
    jobs,
    forge,
    quiet,
    async () => true,
    () => now,
  );
  assert.equal(sync.enabled, true);

  await sync.run();
  assert.equal(reads.length, 1, 'the first pass runs at once');

  now = Date.parse('2026-11-18T05:59:59Z');
  sync.tickSchedule();
  await sync.running;
  assert.equal(reads.length, 1, 'before 06:00 nothing runs');

  now = Date.parse('2026-11-18T06:00:00Z');
  sync.tickSchedule();
  await sync.running;
  assert.equal(reads.length, 2, 'at 06:00 the scheduled pass runs');

  now = Date.parse('2026-11-18T06:01:00Z');
  sync.tickSchedule();
  await sync.running;
  assert.equal(reads.length, 2, 'the same slot is not run twice');
});
