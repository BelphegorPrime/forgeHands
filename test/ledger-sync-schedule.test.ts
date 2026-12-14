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

test('LEDGER_SYNC_SCHEDULE is a cron expression that replaces the hours; both set is refused', () => {
  assert.equal(loadConfig(envFor({ LEDGER_SYNC_SCHEDULE: '30 */6 * * *' })).ledgerSyncSchedule, '30 */6 * * *');
  assert.equal(loadConfig(envFor()).ledgerSyncSchedule, null);
  assert.throws(() => loadConfig(envFor({ LEDGER_SYNC_SCHEDULE: '0 */6 * * *', LEDGER_SYNC_HOURS: '6' })), {
    message: 'LEDGER_SYNC_HOURS and LEDGER_SYNC_SCHEDULE are both set: set one of them',
  });
  assert.throws(() => loadConfig(envFor({ LEDGER_SYNC_SCHEDULE: '0 25 * * *' })), {
    message: 'LEDGER_SYNC_SCHEDULE: cron hour "25" must be between 0 and 23',
  });
});

test('a cron-scheduled ledger sync runs only when its time has come, in TZ', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'forgehands-sync-cron-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const config = loadConfig(envFor({ LEDGER_SYNC_SCHEDULE: '0 6 * * *', TZ: 'UTC', DATA_FILE: join(base, 'd.json') }));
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
