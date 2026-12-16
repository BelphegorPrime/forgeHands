// @ts-nocheck -- shares the deliberately loose direct-mode fixtures.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { metrics } from '#src/metrics.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import {
  API,
  commentsOf,
  ctx,
  env,
  event,
  fakeApi,
  fakeForgejo,
  PLANNER,
  quiet,
  repo,
  WORKER,
} from './helpers/direct.ts';

const ready = { id: 3, name: 'ai:ready' };
const plan = { id: 8, name: 'ai:plan' };
const blocked = { id: 9, name: 'operator:required' };
const counter = () => Number(/^forgehands_split_refused_total (\d+)$/m.exec(metrics.render())?.[1] ?? 0);

async function fixture(limit, liveBody, { parentBody = '', failPlannerWrite = false, number = 57 } = {}) {
  const config = loadConfig(
    env({
      SPLIT_LABEL: plan.name,
      SPLIT_DEPTH: limit,
      BLOCKED_LABEL: blocked.name,
      HUMAN_LOGIN: 'marcel',
      FAILURE_ESCALATE: '0',
      RESUME_ATTEMPTS: '0',
      NUDGE_AT_PERCENT: '0',
      MAX_RUN_MINUTES: '1',
      LABEL_ROUTES: JSON.stringify({
        [ready.name]: { profile: WORKER, tier: 'free' },
        [plan.name]: { profile: PLANNER, tier: 'strong' },
      }),
    }),
  );
  const file = join(ctx.dir, 'split-depth-jobs.json');
  const jobs = new JobStore(file);
  await jobs.load();
  const api = fakeApi();
  const forge = fakeForgejo({
    ['GET ' + API + '/issues/' + number]: { number, state: 'open', body: liveBody, labels: [ready] },
    ['GET ' + API + '/issues/56']: { number: 56, state: 'open', body: parentBody, labels: [] },
    ['GET ' + API + '/issues/' + number + '/comments']: [],
    ['POST ' + API + '/issues/' + number + '/comments']: {},
    ['GET ' + API + '/labels']: [plan, blocked],
    ['DELETE ' + API + '/issues/' + number + '/labels/3']: {},
    ['POST ' + API + '/issues/' + number + '/labels']: (_url, body) =>
      failPlannerWrite && body.labels.includes(plan.id) ? { __status: 500 } : {},
  });
  const dispatcher = createDispatcher(
    config,
    jobs,
    (url, request) => (String(url).startsWith('https://forge.example/') ? forge.send(url, request) : api(url, request)),
    quiet,
    () => ctx.clock,
  );
  const finish = async (reason = 'max_iterations', eventBody = 'No parent in the event') => {
    const trigger = event(ready.name, number);
    await dispatcher.enqueue({ ...trigger, issue: { ...trigger.issue, body: eventBody } });
    await dispatcher.tick();
    const job = jobs
      .list()
      .find((entry) => entry.label === ready.name && entry.event.issue.number === number && entry.status === 'running');
    assert.ok(job?.conversation_id, 'worker was started by the dispatcher');
    forge.calls.length = 0;
    if (reason === 'timeout') ctx.clock += 60_001;
    else ctx.states[job.conversation_id] = reason;
    await dispatcher.tick();
    assert.equal(job.result, reason);
  };
  return { file, jobs, forge, finish };
}

for (const [label, limit, body, marked] of [
  ['a root', '1', '', []],
  ['a slice of an unsplit parent', '1', 'Part of #56', []],
  ['a slice below the limit', '2', 'Part of #56', [56]],
]) {
  test('an exhausted worker may send ' + label + ' to the planner', async () => {
    const t = await fixture(limit, body);
    for (const ancestor of marked) t.jobs.recordExhaustionSplit(repo, ancestor);
    const before = counter();
    await t.finish();
    assert.ok(t.forge.wrote().includes('DELETE /issues/57/labels/3'));
    assert.deepEqual(t.forge.calls.find((c) => c.method === 'POST' && c.path.endsWith('/labels'))?.body.labels, [8]);
    assert.equal(counter(), before);
    assert.equal(t.jobs.hasExhaustionSplit(repo, 57), true);
  });
}

for (const [reason, limit, live, eventBody, parents] of [
  ['max_iterations', '1', 'Part of #56', 'No parent in the event', [56]],
  ['stuck', '1', undefined, 'Part of #56', [56]],
  ['timeout', '1', 'Part of #56', 'No parent in the event', [56]],
  ['max_iterations', '2', 'Part of #56', 'No parent in the event', [55, 56]],
]) {
  test(reason + ' at split limit ' + limit + ' hands the ticket to the configured human label', async () => {
    const t = await fixture(limit, live, { parentBody: 'Part of #55' });
    for (const ancestor of parents) t.jobs.recordExhaustionSplit(repo, ancestor);
    const before = counter();
    await t.finish(reason, eventBody);
    assert.deepEqual(t.forge.wrote(), ['POST /issues/57/comments', 'POST /issues/57/labels']);
    assert.deepEqual(t.forge.calls.find((c) => c.method === 'POST' && c.path.endsWith('/labels'))?.body.labels, [9]);
    assert.deepEqual(commentsOf(t.forge), [
      '@marcel ForgeHands: the run for ai:ready ended with "' +
        reason +
        '", and this ticket is already a slice of a split ticket (SPLIT_DEPTH=' +
        limit +
        '). A human has to decide: make it smaller by hand, raise the limits, or drop it.',
    ]);
    assert.equal(counter() - before, 1);
    assert.equal(t.jobs.hasExhaustionSplit(repo, 57), false);
    assert.ok(!t.jobs.list().some((job) => job.label === plan.name));
  });
}

test('disabled split limit does not read ancestry; its successful marker survives a watcher restart', async () => {
  const parent = await fixture(undefined, 'Part of #56');
  parent.jobs.recordExhaustionSplit(repo, 56);
  await parent.finish();
  const beforePlannerWrite = parent.forge.calls.findIndex(
    (call) => call.method === 'POST' && call.path === API + '/issues/57/labels',
  );
  assert.ok(beforePlannerWrite >= 0);
  assert.ok(!parent.forge.calls.slice(0, beforePlannerWrite).some((call) => call.path === API + '/issues/56'));
  const child = await fixture('1', 'Part of #57', { number: 58 });
  assert.equal(child.jobs.hasExhaustionSplit(repo, 57), true, 'the dispatch tick persisted the marker');
  const before = counter();
  await child.finish();
  assert.deepEqual(child.forge.wrote(), ['POST /issues/58/comments', 'POST /issues/58/labels']);
  assert.deepEqual(child.forge.calls.find((c) => c.method === 'POST' && c.path.endsWith('/labels'))?.body.labels, [9]);
  assert.equal(child.jobs.hasExhaustionSplit(repo, 58), false);
  assert.equal(counter() - before, 1);
});

test('a failed planner label write does not create an exhaustion marker', async () => {
  const t = await fixture('0', '', { failPlannerWrite: true });
  await t.finish();
  assert.equal(t.jobs.hasExhaustionSplit(repo, 57), false);
});

test('SPLIT_DEPTH accepts integer boundaries and rejects out-of-range or malformed values', () => {
  for (const raw of [undefined, '0', '1', '10'])
    assert.equal(loadConfig(env({ SPLIT_DEPTH: raw })).splitDepth, Number(raw ?? 0));
  for (const raw of ['-1', '1.5', '11', 'bad']) {
    assert.throws(() => loadConfig(env({ SPLIT_DEPTH: raw })), /SPLIT_DEPTH must be an integer between 0 and 10/);
  }
});
