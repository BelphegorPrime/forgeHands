import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { beginReleasePreparation } from '../../src/release/preparation-attempt.ts';

const identity = {
  repository: 'group/repo',
  issue: 17,
  actor: 'marcel',
  deliveryId: 'native-d1',
  source: 'a'.repeat(40),
  baseline: 'c'.repeat(40),
  changesDigest: 'f'.repeat(64),
  version: '1.0.1',
};
const ok = async () => true;
const session = { status: 'started', conversationId: 'conversation_1' } as const;

test('one durable start for concurrent requests, reuses only the exact receipt after restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fh-release-attempt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let calls = 0;
  const launch = async (attempt: string) => {
    assert.match(attempt, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/);
    calls++;
    return session;
  };
  const concurrent = await Promise.all([
    beginReleasePreparation(dir, identity, ok, launch),
    beginReleasePreparation(dir, identity, ok, launch),
  ]);
  assert.equal(calls, 1);
  assert.ok(concurrent.some((result) => result.status === 'started'));
  const replay = await beginReleasePreparation(dir, identity, ok, launch);
  assert.equal(replay.status, 'started');
  if (replay.status !== 'started') assert.fail('expected existing receipt');
  assert.equal(replay.reused, true);
  assert.equal(replay.conversationId, session.conversationId);
  assert.equal(
    (await beginReleasePreparation(dir, { ...identity, source: 'b'.repeat(40) }, ok, launch)).status,
    'blocked',
  );
  assert.equal(calls, 1);
});

test('stale proof, bad persistence and an ambiguous response never cause a duplicate start', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fh-release-attempt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let calls = 0;
  let checks = 0;
  const launch = async () => {
    calls++;
    throw new Error('lost response');
  };
  assert.equal((await beginReleasePreparation(dir, identity, async () => ++checks === 1, launch)).status, 'blocked');
  assert.equal(calls, 0);
  assert.equal((await beginReleasePreparation(dir, identity, ok, launch)).status, 'blocked');
  const another = { ...identity, deliveryId: 'native-d2' };
  await symlink(dir, join(dir, 'link'));
  assert.equal((await beginReleasePreparation(join(dir, 'link'), another, ok, launch)).status, 'blocked');
  assert.equal(calls, 0);
  assert.equal((await beginReleasePreparation(dir, another, ok, launch)).status, 'blocked');
  assert.equal((await beginReleasePreparation(dir, another, ok, launch)).status, 'blocked');
  assert.equal(calls, 1);
});

test('a different delivery for the same repository cannot bypass an unresolved launch', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fh-release-repo-slot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let calls = 0;
  const ambiguous = async () => {
    calls++;
    return { status: 'unconfirmed' } as const;
  };
  const next = { ...identity, issue: 18, deliveryId: 'native-d2' };
  const first = await beginReleasePreparation(dir, identity, ok, ambiguous);
  assert.deepEqual(first, { status: 'blocked', reason: 'release_preparation_start_unconfirmed' });
  assert.deepEqual(await beginReleasePreparation(dir, next, ok, ambiguous), {
    status: 'blocked',
    reason: 'release_preparation_repository_busy',
  });
  assert.equal(calls, 1);
  // Another repository remains independent even when this repository lacks any terminal proof.
  assert.equal(
    (await beginReleasePreparation(dir, { ...next, repository: 'group/another' }, ok, async () => session)).status,
    'started',
  );
});

test('only the exact terminal owner frees its repository; replay cannot free a successor', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fh-release-repo-complete-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let launches = 0;
  const launch = async () => {
    launches++;
    return session;
  };
  const next = { ...identity, issue: 18, deliveryId: 'native-d2' };
  const other = { ...identity, issue: 19, deliveryId: 'native-d3' };
  const candidates = await Promise.all([
    beginReleasePreparation(dir, identity, ok, launch),
    beginReleasePreparation(dir, next, ok, launch),
  ]);
  assert.equal(launches, 1);
  const started = candidates.find((candidate) => candidate.status === 'started');
  assert.ok(started?.status === 'started');
  assert.ok(
    candidates.some(
      (candidate) => candidate.status === 'blocked' && candidate.reason === 'release_preparation_repository_busy',
    ),
  );
  assert.equal(await started.complete(), true);
  assert.equal((await beginReleasePreparation(dir, other, ok, launch)).status, 'started');
  assert.equal(await started.complete(), false);
  assert.equal(
    (await beginReleasePreparation(dir, { ...other, deliveryId: 'native-d4' }, ok, launch)).status,
    'blocked',
  );
  assert.equal(launches, 2);
});
