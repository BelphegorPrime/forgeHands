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
  const ordered = first.dispatcher.scheduler.orderQueued(queued, ctx.clock).map((job) => job.event.issue.number);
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

// With inheritance on and several eligible repositories, one `pickNext` pass must read the waiting ledger exactly once:
// `inheritedPriorities` sorts it on every read (`jobs.list('waiting')`), so a snapshot per repository would multiply that work
// as the repository count grows. The waiting tickets also make the snapshot non-empty, so the read is real work, not a shortcut.
test('pickNext reads inherited priorities once for several eligible repositories', async () => {
  const tickets = [
    ['o/a', 1],
    ['o/a', 3],
    ['o/b', 1],
    ['o/b', 3],
    ['o/c', 1],
    ['o/c', 3],
  ];
  const { jobs, dispatcher } = await buildQueue(
    {
      ALLOWED_REPOS: 'o/a,o/b,o/c',
      HUMAN_LOGIN: 'marcel',
      MAX_CONCURRENT: '3',
      PRIORITY_LABELS: '{"prio:high":50}',
      PRIORITY_INHERIT: '1',
    },
    tickets,
    'queue-order-multi.json',
  );
  // One waiting, prioritised ticket per repository lending its priority to that repository's #3.
  for (const full of ['o/a', 'o/b', 'o/c']) {
    jobs.add({
      key: full + '#9:ai:ready',
      label: 'ai:ready',
      event: {
        type: 'issues.labeled',
        label: 'ai:ready',
        repository: { full_name: full, clone_url: 'https://forge.example/' + full + '.git', default_branch: 'main' },
        issue: {
          number: 9,
          title: 'T',
          body: 'B',
          html_url: 'https://forge.example/' + full + '/issues/9',
          labels: ['ai:ready'],
        },
        sender: { login: 'marcel' },
      },
      status: 'waiting',
      waiting_for: [3],
      waiting_for_local: [3],
      created: ctx.clock + 100,
    });
    jobs.setLabels(full + '#9', ['ai:ready', 'prio:high']);
    jobs.setPrioritySetter(full + '#9', 'prio:high', 'marcel');
  }
  const original = jobs.list.bind(jobs);
  let waitingReads = 0;
  jobs.list = (status) => {
    if (status === 'waiting') waitingReads += 1;
    return original(status);
  };
  const pick = dispatcher.scheduler.pickNext(ctx.clock, new Set());
  assert.equal(waitingReads, 1, 'one pickNext pass reads the waiting ledger once, not once per repository');
  // The snapshot is really used: each repository head is its blocker #3, lent the waiting ticket's priority.
  assert.equal(pick.event.repository.full_name + '#' + pick.event.issue.number, 'o/a#3');
  assert.deepEqual(
    dispatcher.scheduler
      .orderQueued(
        jobs.list('queued').filter((job) => job.event.repository.full_name === 'o/b'),
        ctx.clock,
      )
      .map((job) => job.event.issue.number),
    [3, 1],
  );
});

test('pickNext finds the first queued job without sorting all eligible jobs', async () => {
  // A deterministic permutation, so the former sort cannot fast-path an already ordered queue.
  const length = 64;
  const tickets = Array.from({ length }, (_, i) => ['o/a', ((i * 37) % length) + 1]);
  const { dispatcher } = await buildQueue(
    { ALLOWED_REPOS: 'o/a', MAX_CONCURRENT: '1' },
    tickets,
    'queue-order-linear.json',
  );
  const scheduler = dispatcher.scheduler;
  const before = scheduler.before.bind(scheduler);
  let comparisons = 0;
  scheduler.before = (...args) => {
    comparisons++;
    return before(...args);
  };
  assert.equal(dispatcher.scheduler.pickNext(ctx.clock, new Set())?.event.issue.number, 1);
  assert.equal(comparisons, length - 1, 'select one head with a single scan');
});
