import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildQueue as viewOf } from '../src/agent/queue.ts';
import { ctx, buildQueue as setup, startOrder } from './helpers/direct.ts';

// The queue view must list the startable jobs in the order a replay of the scheduler starts them, so that the operator sees what runs next.
const repository = 'o/a';
const extra = { ALLOWED_REPOS: repository, HUMAN_LOGIN: 'marcel', PRIORITY_LABELS: '{"prio:high":50}' };
const tickets = [5, 11, 80, 90, 101, 200].map((n) => [repository, n]);
const clock = () => Number(ctx.clock);

test('the startable rows of the queue equal the start order of a replay, also after a start finished', async () => {
  const { dispatcher, jobs } = await setup(extra, tickets, 'queue-replay.json');
  jobs.setLabels('o/a#90', ['ai:ready', 'prio:high']);
  jobs.setPrioritySetter('o/a#90', 'prio:high', 'marcel');
  const child = jobs.list('queued').find((job) => job.event.issue.number === 80)!;
  child.root = 5;
  // A ticket with an open dependency waits; the view lists it apart and the replay does not start it.
  const blocked = jobs.list('queued').find((job) => job.event.issue.number === 101)!;
  Object.assign(blocked, { status: 'waiting', waiting_for: [200], waiting_for_local: [200] });

  const first = viewOf(dispatcher, repository, clock());
  const firstKeys = first.startable.map((row) => row.issue);
  assert.equal(firstKeys.length, 5);
  assert.deepEqual(
    first.waiting.map((row) => row.issue),
    [101],
  );
  assert.deepEqual(await startOrder(dispatcher, jobs, 1), [repository + '#' + firstKeys[0]]);
  // The run that started is over: the ledger records it, and the next view and replay start from what is left.
  for (const job of jobs.list('running')) Object.assign(job, { status: 'done' });

  const second = viewOf(dispatcher, repository, clock());
  const secondKeys = second.startable.map((row) => row.issue);
  assert.deepEqual(secondKeys, firstKeys.slice(1));
  assert.deepEqual(
    await startOrder(dispatcher, jobs, secondKeys.length),
    secondKeys.map((issue) => repository + '#' + issue),
  );
});
