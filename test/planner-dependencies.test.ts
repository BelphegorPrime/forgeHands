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

async function buildPlanner(routes) {
  const config = loadConfig(env({ LABEL_ROUTES: JSON.stringify({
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
