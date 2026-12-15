// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// Priority inheritance (PRIORITY_INHERIT): an open dependency sorts with the priority of the ticket it blocks (#248).

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import { ctx, env, event, fakeApi, quiet, startOrder, starts } from './helpers/direct.ts';

const REPO = { full_name: 'o/a', clone_url: 'https://forge.example/o/a.git', default_branch: 'main' };
const LABELS = { PRIORITY_LABELS: '{"prio:urgent":100,"prio:low":-20}' };

// A dispatcher over the o/a repository with one start at a time. `api` answers the forge and OpenHands calls.
async function setUp(extra, api = fakeApi()) {
  const config = loadConfig(
    env({
      ALLOWED_REPOS: 'o/a',
      HUMAN_LOGIN: 'marcel',
      MAX_CONCURRENT: '1',
      MAX_RUNS_PER_HOUR: '1000',
      ...LABELS,
      ...extra,
    }),
  );
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  return { jobs, dispatcher: createDispatcher(config, jobs, api, quiet, () => ctx.clock) };
}
const ticket = (number) => event('ai:ready', number, { repository: REPO });
// A queued ticket; `created` orders the queue (the earlier one is the older ticket).
function queued(jobs, number, created) {
  jobs.add({ key: 'o/a#' + number + ':ai:ready', label: 'ai:ready', event: ticket(number), status: 'queued', created });
}
// A ticket held back by its open dependencies, set by HUMAN_LOGIN with the given priority label.
function waiting(jobs, number, waitingFor, created, label, verifiedLocal) {
  jobs.add({
    key: 'o/a#' + number + ':ai:ready',
    label: 'ai:ready',
    event: ticket(number),
    status: 'waiting',
    waiting_for: waitingFor,
    waiting_for_local: verifiedLocal,
    created,
  });
  if (label) {
    jobs.setLabels('o/a#' + number, [label]);
    jobs.setPrioritySetter('o/a#' + number, label, 'marcel');
  }
}
// The forge says these issues are open dependencies of the given tickets; everything else goes to the usual fake.
const dependency = (number, repository) => ({
  number,
  state: 'open',
  ...(repository ? { repository: { full_name: repository } } : {}),
});
const forgeSays = (open) => async (url, request) => {
  const path = new URL(url).pathname;
  const match = path.match(/\/issues\/(\d+)\/dependencies$/);
  if (request.method === 'GET' && match)
    return {
      ok: true,
      status: 200,
      json: async () =>
        (open[match[1]] ?? []).map((entry) => (typeof entry === 'number' ? dependency(entry, 'o/a') : entry)),
    };
  return fakeApi()(url, request);
};

test('with PRIORITY_INHERIT the blocker of an urgent ticket starts before an older routine ticket', async () => {
  const { jobs, dispatcher } = await setUp({ PRIORITY_INHERIT: '1' }, forgeSays({ 9: [3] }));
  queued(jobs, 1, ctx.clock);
  queued(jobs, 3, ctx.clock + 1);
  waiting(jobs, 9, [3], ctx.clock + 2, 'prio:urgent');
  assert.deepEqual(await startOrder(dispatcher, jobs, 2), ['o/a#3', 'o/a#1']);
});

test('without PRIORITY_INHERIT the same queue starts ticket 1 first', async () => {
  const { jobs, dispatcher } = await setUp({ PRIORITY_INHERIT: '0' });
  queued(jobs, 1, ctx.clock);
  queued(jobs, 3, ctx.clock + 1);
  waiting(jobs, 9, [3], ctx.clock + 2, 'prio:urgent');
  assert.deepEqual(await startOrder(dispatcher, jobs, 2), ['o/a#1', 'o/a#3']);
});

test('a prioritized ticket never starts while its dependency is open', async () => {
  // Ticket 3 is open for the forge and queued; ticket 9 waits for it. Once 3 has run, 9 still waits: only the forge closing 3 releases it.
  const { jobs, dispatcher } = await setUp({ PRIORITY_INHERIT: '1' }, forgeSays({ 9: [3] }));
  queued(jobs, 3, ctx.clock);
  waiting(jobs, 9, [3], ctx.clock + 1, 'prio:urgent');
  for (let i = 0; i < 4; i++) {
    await dispatcher.tick();
    for (const job of jobs.list('running')) ctx.states[job.conversation_id] = 'finished';
    ctx.clock += 1000;
  }
  assert.deepEqual(
    starts().map((call) => call.body.tags.issue),
    ['3'],
  );
  assert.equal(jobs.list(true).find((job) => job.event.issue.number === 9).status, 'waiting');
});

test('inheritance is transitive: the blocker of a blocker sorts with the urgent ticket too', async () => {
  // 9 waits for 5 and 5 waits for 3: ticket 3 inherits 100 through 5, so it goes before the older routine ticket 1.
  const { jobs, dispatcher } = await setUp({ PRIORITY_INHERIT: '1' }, forgeSays({ 5: [3], 9: [5] }));
  queued(jobs, 1, ctx.clock);
  queued(jobs, 3, ctx.clock + 1);
  waiting(jobs, 5, [3], ctx.clock + 2);
  waiting(jobs, 9, [5], ctx.clock + 3, 'prio:urgent');
  assert.deepEqual(await startOrder(dispatcher, jobs, 2), ['o/a#3', 'o/a#1']);
});

test('a cycle of waits does not hang the scheduler', async () => {
  // 3 and 5 wait for each other, so neither is queued; ticket 1 is queued and starts. The inheritance passes are capped, so the tick returns.
  const { jobs, dispatcher } = await setUp({ PRIORITY_INHERIT: '1' });
  queued(jobs, 1, ctx.clock);
  waiting(jobs, 3, [5], ctx.clock + 1);
  waiting(jobs, 5, [3], ctx.clock + 2, 'prio:urgent');
  assert.deepEqual(await startOrder(dispatcher, jobs, 1), ['o/a#1']);
});

test('the blocker is no longer boosted once the waiting ticket is gone', async () => {
  const { jobs, dispatcher } = await setUp({ PRIORITY_INHERIT: '1' });
  queued(jobs, 1, ctx.clock);
  queued(jobs, 3, ctx.clock + 1);
  waiting(jobs, 9, [3], ctx.clock + 2, 'prio:urgent');
  jobs.remove(jobs.list(true).find((job) => job.event.issue.number === 9).id);
  assert.deepEqual(await startOrder(dispatcher, jobs, 2), ['o/a#1', 'o/a#3']);
});

for (const { name, dependencies, wait, order } of [
  {
    name: 'a foreign blocker with the same number does not mask a verified local blocker',
    dependencies: [dependency(3, 'o/b'), dependency(3, 'O/A')],
    wait: [3, 3],
    order: [3, 1],
  },
  {
    name: 'a dependency of another repository lends nothing to a local ticket with the same number',
    dependencies: [dependency(3, 'o/b')],
    wait: [3],
    order: [1, 3],
  },
  {
    name: 'a dependency with no repository identity holds the donor but does not lend priority',
    dependencies: [dependency(3)],
    wait: [3],
    order: [1, 3],
  },
]) {
  test(name, async () => {
    const { jobs, dispatcher } = await setUp({ PRIORITY_INHERIT: '1' }, forgeSays({ 9: dependencies }));
    queued(jobs, 1, ctx.clock);
    queued(jobs, 3, ctx.clock + 1);
    jobs.setLabels('o/a#9', ['prio:urgent']);
    jobs.setPrioritySetter('o/a#9', 'prio:urgent', 'marcel');
    assert.equal((await dispatcher.enqueueOne(ticket(9))).status, 'waiting');
    assert.deepEqual(jobs.list('waiting')[0].waiting_for, wait);
    assert.deepEqual(
      await startOrder(dispatcher, jobs, 2),
      order.map((number) => `o/a#${number}`),
    );
  });
}

test('legacy wait numbers are refreshed from the forge before they can lend priority', async () => {
  const { jobs, dispatcher } = await setUp(
    { PRIORITY_INHERIT: '1' },
    forgeSays({ 9: [dependency(3), dependency(4, 'o/a')] }),
  );
  queued(jobs, 1, ctx.clock);
  queued(jobs, 3, ctx.clock + 1);
  queued(jobs, 4, ctx.clock + 2);
  waiting(jobs, 9, [3, 4], ctx.clock + 3, 'prio:urgent', []);
  assert.equal(dispatcher.scheduler.pickNext(ctx.clock, new Set()).event.issue.number, 1);
  assert.deepEqual(await startOrder(dispatcher, jobs, 3), ['o/a#4', 'o/a#1', 'o/a#3']);
  assert.deepEqual(jobs.list('waiting')[0].waiting_for, [3, 4]);
  assert.deepEqual(jobs.list('waiting')[0].waiting_for_local, [4]);
});
