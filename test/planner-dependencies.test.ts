// @ts-nocheck -- fixtures and fakes are deliberately loose.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from '../src/store/jobs.ts';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { loadConfig } from '../src/config.ts';
import { ctx, PLANNER, WORKER, REVIEWER, repo, quiet, env, fakeApi, event, starts, API, fakeForgejo, issue, closedEvent } from './helpers/direct.ts';

beforeEach(async () => { ctx.dir = await mkdtemp(join(tmpdir(), 'forgehands-direct-')); ctx.clock = 1_000_000; ctx.calls = []; ctx.states = {}; ctx.costs = {}; ctx.failStarts = false; });

async function buildPlanner(routes, extra = {}) {
  const config = loadConfig(env({ ...extra, LABEL_ROUTES: JSON.stringify({
    'ai:ready': { profile: WORKER, tier: 'free' },
    'ai:plan': { profile: PLANNER, tier: 'strong' },
    'epic:done': { profile: REVIEWER, tier: 'strong', max_iterations: 40, on: 'epic_done' }
  }) }));
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const forgejo = fakeForgejo(routes);
  const api = fakeApi();
  const send = (url, request) => String(url).startsWith('https://forge.example/') ? forgejo.send(url, request) : api(url, request);
  return { jobs, dispatcher: new Dispatcher(config, jobs, send, quiet, () => ctx.clock) };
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

test('closing last dependency starts waiting planner', async () => {
  let dependencies = [issue(1, 'open')];
  const routes = {
    ['GET ' + API + '/issues/4/dependencies']: () => dependencies,
    ['GET ' + API + '/issues/1/blocks']: [issue(4, 'open')]
  };
  const { dispatcher, jobs } = await buildPlanner(routes);
  jobs.add({ key: 'owner/hello#4:ai:plan', label: 'ai:plan', event: { ...event('ai:plan', 4), label: 'ai:plan' }, status: 'waiting', waiting_for: [1], created: ctx.clock });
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
  const { dispatcher, jobs } = await buildPlanner({
    ['GET ' + API + '/issues/26']: plannerIssue,
    ['GET ' + API + '/issues/26/dependencies']: () => [issue(25, dependencyState)],
    ['GET ' + API + '/issues/25/blocks']: [plannerIssue],
  }, { HUMAN_LOGIN: 'marcel' });

  const first = event('ai:plan', 26);
  assert.equal((await dispatcher.enqueue(first)).status, 'queued');
  await dispatcher.tick();
  const initial = jobs.list().at(-1);
  ctx.states[initial.conversation_id] = 'finished';
  await dispatcher.tick();
  assert.equal(jobs.list().at(-1).status, 'done');
  assert.deepEqual(initial.deps_before, [25]);

  dependencyState = 'open';
  const answer = { ...first, type: 'issues.commented', action: 'created', source: 'forgejo', comment: { id: '601', login: 'marcel' } };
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
