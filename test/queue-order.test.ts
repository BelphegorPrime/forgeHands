// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// Scheduler.orderQueued must give the order jobs of one repository actually start in, so a later queue view built on it
// cannot drift from what starts. Ticket #40 carries a prio:high label set by HUMAN_LOGIN, #30 is part of root #2.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ctx, buildQueue, startOrder } from './helpers/direct.ts';

const TICKETS = [
  ['o/a', 30],
  ['o/a', 10],
  ['o/a', 40],
  ['o/a', 20],
  ['o/a', 50],
];

// One repository, one start at a time: #40 by label priority, then #30 by its old root, then the rest by own number.
async function setup(file) {
  const { jobs, dispatcher } = await buildQueue(
    {
      ALLOWED_REPOS: 'o/a',
      HUMAN_LOGIN: 'marcel',
      MAX_CONCURRENT: '1',
      PRIORITY_LABELS: '{"prio:high":50}',
    },
    TICKETS,
    file,
  );
  jobs.setLabels('o/a#40', ['ai:ready', 'prio:high']);
  jobs.setPrioritySetter('o/a#40', 'prio:high', 'marcel');
  for (const job of jobs.list('queued')) {
    if (job.event.issue.number === 30) job.root = 2;
  }
  return { jobs, dispatcher };
}

test('orderQueued gives the start order of one repository', async () => {
  const first = await setup('queue-order-first.json');
  const queued = first.jobs.list('queued');
  const inputOrder = queued.map((job) => job.event.issue.number);
  const ordered = first.dispatcher.orderQueued(queued, ctx.clock).map((job) => job.event.issue.number);
  assert.deepEqual(ordered, [40, 30, 10, 20, 50]);
  assert.deepEqual(
    queued.map((job) => job.event.issue.number),
    inputOrder,
    'orderQueued returns a copy and leaves its input alone',
  );

  const second = await setup('queue-order-second.json');
  const started = (await startOrder(second.dispatcher, second.jobs, 5)).map((entry) => Number(entry.split('#')[1]));
  assert.deepEqual(ordered, started);
});
