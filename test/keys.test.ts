// @ts-nocheck -- fixtures are deliberately loose; typing them is a follow-up (src/ is checked strictly).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { botKey, issueOfKey, prKey, repositoryOfKey, ticketKey } from '../src/utils/keys.ts';

test('ticket, pull request and bot keys lower-case the repository, so a lookup never misses on spelling', () => {
  assert.equal(ticketKey('Owner/Hello', 7), 'owner/hello#7');
  assert.equal(prKey('Owner/Hello', 7), 'owner/hello#pr7');
  assert.equal(botKey('Owner/Hello', 7), 'owner/hello!pr7');
});

test('a key is read back to its repository and issue number in all three forms', () => {
  assert.equal(repositoryOfKey('owner/hello#7'), 'owner/hello');
  assert.equal(repositoryOfKey('owner/hello#pr7'), 'owner/hello');
  assert.equal(repositoryOfKey('owner/hello!pr7:ai:ready'), 'owner/hello');
  assert.equal(issueOfKey('owner/hello#7'), 7);
  assert.equal(issueOfKey('owner/hello!pr7'), 0);
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from '../src/store/jobs.ts';

const job = (key: string, extra: object = {}) => ({
  key,
  label: 'ai:ready',
  status: 'done',
  created: 1,
  event: { repository: { full_name: 'owner/hello' }, issue: { number: 1, title: 't' } },
  ...extra,
});

test('a ticket is closed when every job of it is archived, and a merged but archived-less ticket stays open', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-closed-'));
  try {
    const jobs = new JobStore(join(dir, 'jobs.json'));
    jobs.add(job('owner/hello#1:ai:ready', { archived_view: true }));
    jobs.add(job('owner/hello#2:ai:ready', { archived_view: true }));
    jobs.add(job('owner/hello#2:ai:changes'));
    jobs.add(job('owner/hello#3:ai:ready', { merged_at: 5 }));
    jobs.add(job('owner/hello#4'));
    assert.equal(jobs.isClosed('owner/hello#1'), true);
    assert.equal(jobs.isClosed('owner/hello#2'), false);
    assert.equal(jobs.isClosed('owner/hello#3'), false);
    // A legacy bare key cannot be marked closed, so it does not keep its ticket open.
    assert.equal(jobs.isClosed('owner/hello#4'), true);
    assert.equal(jobs.isClosed('owner/hello#9'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

import { localWaits, waitGraph } from '../src/agent/waits.ts';

test('only verified same-repository numbers make an edge of the wait graph', () => {
  const waiting = {
    ...job('owner/hello#1:ai:ready'),
    status: 'waiting',
    waiting_for: [5, 6],
    waiting_for_local: [5],
  };
  assert.deepEqual(localWaits(waiting), [5]);
  assert.deepEqual([...(waitGraph([waiting], false).get('owner/hello#1') ?? [])], ['owner/hello#5']);
  assert.deepEqual(localWaits({ ...waiting, waiting_for_local: undefined }), []);
});
