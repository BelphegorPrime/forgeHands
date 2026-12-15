// @ts-nocheck -- fixtures and fakes are deliberately loose.

import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import {
  API,
  closedEvent,
  ctx,
  ESCALATE,
  env,
  event,
  fakeApi,
  fakeForgejo,
  issue,
  PLANNER,
  quiet,
  REVIEWER,
  repo,
  starts,
  WORKER,
} from './helpers/direct.ts';

beforeEach(async () => {
  ctx.dir = await mkdtemp(join(tmpdir(), 'forgehands-direct-'));
  ctx.clock = 1_000_000;
  ctx.calls = [];
  ctx.states = {};
  ctx.costs = {};
  ctx.failStarts = false;
});

async function buildPlanner(routes, extra = {}) {
  const config = loadConfig(
    env({
      ...extra,
      LABEL_ROUTES: JSON.stringify(
        extra.LABEL_ROUTES
          ? JSON.parse(extra.LABEL_ROUTES)
          : {
              'ai:ready': { profile: WORKER, tier: 'free' },
              'ai:plan': { profile: PLANNER, tier: 'strong' },
              'epic:done': { profile: REVIEWER, tier: 'strong', max_iterations: 40, on: 'epic_done' },
            },
      ),
    }),
  );
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const forgejo = fakeForgejo(routes);
  const api = fakeApi();
  const send = (url, request) =>
    String(url).startsWith('https://forge.example/') ? forgejo.send(url, request) : api(url, request);
  return { jobs, forgejo, dispatcher: createDispatcher(config, jobs, send, quiet, () => ctx.clock) };
}

test('planner label on ticket with open dependency waits instead of starting', async () => {
  const { dispatcher, jobs } = await buildPlanner({ ['GET ' + API + '/issues/4/dependencies']: [issue(1, 'open')] });
  assert.deepEqual(await dispatcher.enqueue(event('ai:plan', 4)), { status: 'waiting' });
  assert.deepEqual(jobs.list()[0].waiting_for, [1]);
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.equal(jobs.list()[0].status, 'waiting');
});

test('planner label on ticket whose dependencies are closed starts as before', async () => {
  const { dispatcher } = await buildPlanner({ ['GET ' + API + '/issues/4/dependencies']: [issue(1, 'closed')] });
  assert.equal((await dispatcher.enqueue(event('ai:plan', 4))).status, 'queued');
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  assert.equal(starts()[0].body.agent_profile_id, PLANNER);
});

test('dependency added after planner label was queued holds planner back before it starts', async () => {
  let answer = [];
  const { dispatcher, jobs } = await buildPlanner({ ['GET ' + API + '/issues/4/dependencies']: () => answer });
  assert.equal((await dispatcher.enqueue(event('ai:plan', 4))).status, 'queued');
  answer = [issue(1, 'open')];
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.equal(jobs.list()[0].status, 'waiting');
  assert.deepEqual(jobs.list()[0].waiting_for, [1]);
});

test('planner snapshot records only verified local open blockers for inheritance', async () => {
  let reads = 0;
  const { dispatcher, jobs } = await buildPlanner({
    ['GET ' + API + '/issues/4/dependencies']: () =>
      ++reads < 3
        ? []
        : [
            issue(1, 'open', { repository: { full_name: 'OWNER/HELLO' } }),
            issue(2, 'open', { repository: { full_name: 'owner/other' } }),
            issue(3, 'open'),
            issue(4, 'closed', { repository: { full_name: 'owner/hello' } }),
          ],
  });
  assert.equal((await dispatcher.enqueue(event('ai:plan', 4))).status, 'queued');
  await dispatcher.tick();
  const running = jobs.list('running')[0];
  assert.deepEqual(running.deps_before, [1, 2, 3, 4]);
  assert.deepEqual(running.local_parent_deps, [1]);
});

test('closing last dependency starts waiting planner', async () => {
  let dependencies = [issue(1, 'open')];
  const routes = {
    ['GET ' + API + '/issues/4/dependencies']: () => dependencies,
    ['GET ' + API + '/issues/1/blocks']: [issue(4, 'open')],
  };
  const { dispatcher, jobs } = await buildPlanner(routes);
  jobs.add({
    key: 'owner/hello#4:ai:plan',
    label: 'ai:plan',
    event: { ...event('ai:plan', 4), label: 'ai:plan' },
    status: 'waiting',
    waiting_for: [1],
    waiting_for_local: [1],
    created: ctx.clock,
  });
  dependencies = [issue(1, 'closed')];
  assert.equal(await dispatcher.onClosed(closedEvent(1)), 'started #4');
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  assert.equal(starts()[0].body.agent_profile_id, PLANNER);
});

test('answer of operator on planner with open dependency waits, and starts when the dependency is closed', async () => {
  // Reopen a known dependency so the answer is not mistaken for a planner-created sub-issue.
  let dependencyState = 'closed';
  const plannerIssue = issue(26, 'open', { labels: [{ name: 'ai:plan' }] });
  const { dispatcher, jobs } = await buildPlanner(
    {
      ['GET ' + API + '/issues/26']: plannerIssue,
      ['GET ' + API + '/issues/26/dependencies']: () => [issue(25, dependencyState)],
      ['GET ' + API + '/issues/25/blocks']: [plannerIssue],
    },
    { HUMAN_LOGIN: 'marcel' },
  );

  const first = event('ai:plan', 26);
  assert.equal((await dispatcher.enqueue(first)).status, 'queued');
  await dispatcher.tick();
  const initial = jobs.list().at(-1);
  ctx.states[initial.conversation_id] = 'finished';
  await dispatcher.tick();
  assert.equal(jobs.list().at(-1).status, 'done');
  assert.deepEqual(initial.deps_before, [25]);

  dependencyState = 'open';
  const answer = {
    ...first,
    type: 'issues.commented',
    action: 'created',
    source: 'forgejo',
    comment: { id: '601', login: 'marcel' },
  };
  assert.equal(await dispatcher.onComment(answer), 'waiting');
  assert.equal(starts().length, 1);
  const waiting = jobs.list().at(-1);
  assert.equal(waiting.event.plan_answer, true);
  assert.equal(waiting.status, 'waiting');
  assert.deepEqual(waiting.waiting_for, [25]);

  await dispatcher.tick();
  assert.equal(starts().length, 1);
  dependencyState = 'closed';
  assert.equal(await dispatcher.onClosed(closedEvent(25)), 'started #26');
  await dispatcher.tick();
  assert.equal(starts().length, 2);
  assert.equal(starts()[1].body.agent_profile_id, PLANNER);
});

// The stall watchdog (ReviewSweep.watchStalled) next to a planner ticket with an open dependency.
async function finishedPlanner(labels, extra = {}) {
  let deps = [issue(1, 'closed')];
  const routes = {
    ['GET ' + API + '/issues/4/dependencies']: () => deps,
    ['GET ' + API + '/issues/4']: () => ({ number: 4, state: 'open', labels }),
    ['GET ' + API + '/pulls']: [],
  };
  const t = await buildPlanner(routes, { TICKET_STALL_MINUTES: '60', ...extra });
  await t.dispatcher.enqueue(event('ai:plan', 4));
  await t.dispatcher.tick();
  for (const job of t.jobs.list('running')) ctx.states[job.conversation_id] = 'finished';
  await t.dispatcher.tick();
  ctx.clock += 61 * 60000;
  deps = [issue(1, 'open')];
  return t;
}
const noRestart = (labels) => async () => {
  const { dispatcher, jobs } = await finishedPlanner(labels);
  assert.equal(starts().length, 1);
  assert.equal(await dispatcher.sweep.watchStalled('owner/hello', [], ctx.clock), 0);
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  assert.equal(jobs.list().length, 1);
  assert.equal(jobs.stalled.size, 0);
};
test('stall watchdog does not restart a planner with an open dependency', noRestart([{ name: 'ai:plan' }]));
test(
  'stall watchdog does not restart a planner whose issue lost the planner label while a dependency is open',
  noRestart([]),
);

test('stall watchdog retry of a planner that is not an epic label waits for the open dependency', async () => {
  const { dispatcher, jobs } = await finishedPlanner([{ name: 'ai:plan' }], { EPIC_LABEL: 'epic:x' });
  assert.equal(await dispatcher.sweep.watchStalled('owner/hello', [], ctx.clock), 1);
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  assert.deepEqual(
    jobs.list().map((job) => [job.label, job.status]),
    [
      ['ai:plan', 'done'],
      ['ai:plan', 'waiting'],
    ],
  );
  assert.deepEqual(jobs.list()[1].waiting_for, [1]);
});

test('stall watchdog escalation of a planner waits for the open dependency', async () => {
  const { dispatcher, jobs } = await finishedPlanner([{ name: 'ai:plan' }], {
    EPIC_LABEL: 'epic:x',
    LABEL_ROUTES: JSON.stringify({
      'ai:ready': { profile: WORKER, tier: 'free' },
      'ai:plan': { profile: PLANNER, tier: 'strong', escalate_to: 'ai:escalate' },
      'ai:escalate': { profile: ESCALATE, tier: 'strong' },
    }),
  });
  assert.equal(await dispatcher.sweep.watchStalled('owner/hello', [], ctx.clock), 1);
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  assert.deepEqual(
    jobs.list().map((job) => [job.label, job.status]),
    [
      ['ai:plan', 'done'],
      ['ai:escalate', 'waiting'],
    ],
  );
  assert.deepEqual(jobs.list()[1].waiting_for, [1]);
});

test('epic replan waits for open dependency', async () => {
  const { dispatcher, jobs, forgejo } = await buildPlanner({
    ['GET ' + API + '/issues/4/dependencies']: [issue(1, 'open')],
    ['GET ' + API + '/issues/4/labels']: [{ id: 1, name: 'ai:plan' }],
    ['GET ' + API + '/labels']: [{ id: 1, name: 'ai:plan' }],
    ['POST ' + API + '/issues/4/comments']: {},
    ['DELETE ' + API + '/issues/4/labels/1']: {},
    ['POST ' + API + '/issues/4/labels']: {},
  });
  await dispatcher.epicGaps.replan('owner/hello', 4, 'ai:plan', 'criterion 2 missing', ' of main at aaaa1111', 1, 1);
  assert.deepEqual(forgejo.wrote(), ['POST /issues/4/comments', 'DELETE /issues/4/labels/1', 'POST /issues/4/labels']);
  const labelCall = forgejo.calls.find((call) => call.method === 'POST' && call.path === API + '/issues/4/labels');
  assert.deepEqual(labelCall.body, { labels: [1] });
  assert.deepEqual(await dispatcher.enqueue(event('ai:plan', 4)), { status: 'waiting' });
  assert.deepEqual(jobs.list()[0].waiting_for, [1]);
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.equal(jobs.list()[0].status, 'waiting');
});
