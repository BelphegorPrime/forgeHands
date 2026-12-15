import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyControl } from '../src/agent/control.ts';
import { buildQueue } from '../src/agent/queue.ts';
import type { StuckRecord } from '../src/types.ts';
import { ctx, quiet, buildQueue as setup } from './helpers/direct.ts';

const repository = 'o/a';
const clock = () => Number(ctx.clock);
const tickets = [5, 11, 80, 90, 101, 200].map((n) => [repository, n]);
// The free tier keeps one run at a time, so a second queued ticket of it shows the tier limit.
const tiered = {
  ALLOWED_REPOS: 'o/a',
  HUMAN_LOGIN: 'marcel',
  MAX_CONCURRENT: '4',
  MAX_CONCURRENT_PER_TIER: '1',
  LABEL_ROUTES: JSON.stringify({
    'ai:ready': { profile: '11111111-1111-4111-8111-111111111111', tier: 'free' },
  }),
};

function reasonOf(view: ReturnType<typeof buildQueue>, issue: number): string | null | undefined {
  return view.waiting.find((row) => row.issue === issue)?.reason;
}

test('queue reports held by control API while the repository is drained', async () => {
  const { dispatcher, jobs } = await setup(tiered, tickets, 'queue-build-drain.json');
  await applyControl(jobs, 'drain', { repository }, 'local test', clock());
  const view = buildQueue(dispatcher, repository, clock());
  assert.equal(view.startable.length, 0);
  assert.ok(view.waiting.length > 0);
  assert.ok(view.waiting.every((row) => row.reason === 'held by control API'));
});

test('queue reports a blocked pull request as the reason a ticket waits behind it', async () => {
  const { dispatcher, jobs } = await setup(tiered, tickets, 'queue-build-blocked.json');
  const [waiting] = jobs.list('queued');
  Object.assign(waiting, { status: 'waiting', waiting_for: [11], waiting_for_local: [11] });
  jobs.stuck.set('o/a#11', { repository, issue: 11, blocked: true } as unknown as StuckRecord);
  assert.equal(
    reasonOf(buildQueue(dispatcher, repository, clock()), waiting.event.issue.number),
    'blocked pull request #11',
  );
});

test('queue reports the tier limit with its tier name', async () => {
  const { dispatcher, jobs } = await setup(tiered, tickets, 'queue-build-tier.json');
  const [running, first, second] = jobs.list('queued');
  Object.assign(running, { status: 'running' });
  const view = buildQueue(dispatcher, repository, clock());
  assert.equal(reasonOf(view, first.event.issue.number), 'tier limit (free)');
  assert.equal(reasonOf(view, second.event.issue.number), 'tier limit (free)');
});

test('queue reports the hourly limit and low disk space', async () => {
  const { dispatcher, jobs } = await setup(
    { ...tiered, MAX_RUNS_PER_HOUR: '1', MAX_CONCURRENT_PER_TIER: '4' },
    tickets,
    'queue-build-hourly.json',
  );
  const [started, queued] = jobs.list('queued');
  Object.assign(started, { status: 'running', started: clock() });
  assert.equal(reasonOf(buildQueue(dispatcher, repository, clock()), queued.event.issue.number), 'hourly limit');

  dispatcher.workspace.holding = true;
  Object.assign(started, { status: 'done' });
  assert.equal(reasonOf(buildQueue(dispatcher, repository, clock()), queued.event.issue.number), 'disk');
});

test('queue splits a mixed ledger into running, startable and waiting, without conversation ids', async () => {
  const { dispatcher, jobs } = await setup(
    { ...tiered, MAX_CONCURRENT_PER_TIER: '4' },
    tickets,
    'queue-build-mixed.json',
  );
  const [running, waiting, startable] = jobs.list('queued');
  Object.assign(running, { status: 'running', started: clock(), conversation_id: 'private-conversation' });
  Object.assign(waiting, { status: 'waiting', waiting_for: [199], waiting_for_local: [199] });
  const view = buildQueue(dispatcher, repository, clock());
  assert.deepEqual(
    view.running.map((row) => row.issue),
    [running.event.issue.number],
  );
  assert.deepEqual(
    view.waiting.map((row) => row.issue),
    [waiting.event.issue.number],
  );
  assert.ok(view.startable.some((row) => row.issue === startable.event.issue.number));
  assert.doesNotMatch(JSON.stringify(view), /conversation_id|private-conversation/);
});
