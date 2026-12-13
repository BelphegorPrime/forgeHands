// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// JobStore.commitMeta: one meta fact changed, written, and taken back when the write fails, all in one queue.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore, META_UNCHANGED } from '../src/store/jobs.ts';

const NOW = 1_700_000_000_000;
let dir;
let jobs;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'meta-commit-'));
  jobs = new JobStore(join(dir, 'jobs.json'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

// Makes the next `failures` writes fail, then lets the rest through.
function failWrites(failures) {
  const write = jobs.write.bind(jobs);
  let left = failures;
  jobs.write = async (now) => {
    if (left-- > 0) throw new Error('disk full');
    return write(now);
  };
}

test('a committed meta value is written and readable', async () => {
  await jobs.commitMeta('digest_sent', () => '2026-01-02', NOW);
  assert.equal(jobs.meta.digest_sent, '2026-01-02');
  const reloaded = new JobStore(jobs.file);
  await reloaded.load();
  assert.equal(reloaded.meta.digest_sent, '2026-01-02');
});

test('the mutation works on a copy, so the stored value is untouched until the write succeeds', async () => {
  await jobs.commitMeta('control_limits', () => ({ action: 'clear', at: 1 }), NOW);
  const before = jobs.meta.control_limits;
  let seen;
  await jobs.commitMeta(
    'control_limits',
    (draft) => {
      seen = draft;
      draft.at = 2;
      return draft;
    },
    NOW,
  );
  assert.notEqual(seen, before);
  assert.equal(before.at, 1);
  assert.equal(jobs.meta.control_limits.at, 2);
});

test('a failed write restores the previous meta value', async () => {
  await jobs.commitMeta('digest_sent', () => '2026-01-01', NOW);
  failWrites(1);
  await assert.rejects(
    jobs.commitMeta('digest_sent', () => '2026-01-02', NOW),
    /disk full/,
  );
  assert.equal(jobs.meta.digest_sent, '2026-01-01');
});

test('a failed write deletes a key that did not exist', async () => {
  failWrites(1);
  await assert.rejects(
    jobs.commitMeta('control', (control = {}) => ({ ...control, global: {} }), NOW),
    /disk full/,
  );
  assert.equal(Object.hasOwn(jobs.meta, 'control'), false);
});

test('returning undefined removes the key', async () => {
  await jobs.commitMeta('digest_sent', () => '2026-01-01', NOW);
  await jobs.commitMeta('digest_sent', () => undefined, NOW);
  assert.equal(Object.hasOwn(jobs.meta, 'digest_sent'), false);
});

test("two overlapping commits: the first fails, the second one's change survives", async () => {
  failWrites(1);
  const first = jobs.commitMeta('digest_sent', () => 'first', NOW);
  const second = jobs.commitMeta('e2e', () => ({ version: '2' }), NOW);
  await assert.rejects(first, /disk full/);
  await second;
  assert.equal(Object.hasOwn(jobs.meta, 'digest_sent'), false);
  assert.deepEqual(jobs.meta.e2e, { version: '2' });
});

test("two overlapping commits on one key: the second starts from the first one's rolled-back value", async () => {
  await jobs.commitMeta('digest_sent', () => 'base', NOW);
  failWrites(1);
  const first = jobs.commitMeta('digest_sent', () => 'first', NOW);
  let secondSaw;
  const second = jobs.commitMeta(
    'digest_sent',
    (draft) => {
      secondSaw = draft;
      return 'second';
    },
    NOW,
  );
  await assert.rejects(first, /disk full/);
  await second;
  assert.equal(secondSaw, 'base');
  assert.equal(jobs.meta.digest_sent, 'second');
});

test('a record keyed by outside names keeps no prototype in the copy', async () => {
  await jobs.commitMeta(
    'provider_breakers',
    (records = Object.create(null)) => {
      records.fast = { state: 'closed', failures: [], opened_at: null, retry_at: null, trial: null };
      return records;
    },
    NOW,
  );
  let copy;
  await jobs.commitMeta(
    'provider_breakers',
    (draft) => {
      copy = draft;
      return draft;
    },
    NOW,
  );
  assert.equal(Object.getPrototypeOf(copy), null);
});

test('a commit that changes nothing skips the write and leaves the value as it was', async () => {
  await jobs.commitMeta('digest_sent', () => '2026-01-01', NOW);
  let writes = 0;
  const write = jobs.write.bind(jobs);
  jobs.write = async (now) => {
    writes++;
    return write(now);
  };
  assert.equal(await jobs.commitMeta('digest_sent', () => META_UNCHANGED, NOW), false);
  assert.equal(writes, 0);
  assert.equal(jobs.meta.digest_sent, '2026-01-01');
  assert.equal(await jobs.commitMeta('digest_sent', () => '2026-01-02', NOW), true);
  assert.equal(writes, 1);
});
