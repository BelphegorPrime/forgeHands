// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from '../src/store/jobs.ts';

const DAY = 86400000;
const NOW = 1_700_000_000_000;
let dir;
const file = () => join(dir, 'jobs.json');

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-infra-ci-ledger-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test('infrastructure retry records survive a restart', async () => {
  const store = new JobStore(file());
  store.infraRetries.set('owner/repo@abc', {
    repository: 'owner/repo',
    sha: 'abc',
    retries: 2,
    handed: false,
    at: NOW,
  });
  await store.persist(NOW);
  const loaded = new JobStore(file());
  await loaded.load();
  assert.deepEqual(loaded.infraRetries.get('owner/repo@abc'), {
    repository: 'owner/repo',
    sha: 'abc',
    retries: 2,
    handed: false,
    at: NOW,
  });
});

test('infrastructure retry records older than 30 days are pruned', async () => {
  const store = new JobStore(file());
  store.infraRetries.set('owner/repo@old', {
    repository: 'owner/repo',
    sha: 'old',
    retries: 1,
    handed: true,
    at: NOW - 31 * DAY,
  });
  store.infraRetries.set('owner/repo@new', {
    repository: 'owner/repo',
    sha: 'new',
    retries: 1,
    handed: false,
    at: NOW,
  });
  await store.persist(NOW);
  const saved = JSON.parse(await readFile(file(), 'utf8'));
  assert.deepEqual(Object.keys(saved.infra_retries), ['owner/repo@new']);
});

test('invalid infrastructure retry records are dropped and logged', async () => {
  await writeFile(
    file(),
    JSON.stringify({
      version: 2,
      jobs: [],
      infra_retries: {
        'owner/repo@abc': { repository: 'owner/repo', sha: 'abc', retries: 'x', handed: false, at: NOW },
      },
    }),
  );
  const lines = [];
  const store = new JobStore(file(), { error: (...args) => lines.push(args.join(' ')) });
  await store.load();
  assert.equal(store.infraRetries.size, 0);
  assert.deepEqual(lines, ['ledger: dropped an invalid entry of infra_retries (owner/repo@abc)']);
});

test('a ledger without infra_retries loads with an empty map', async () => {
  await writeFile(file(), JSON.stringify({ version: 2, jobs: [] }));
  const store = new JobStore(file());
  await store.load();
  assert.equal(store.infraRetries.size, 0);
});
