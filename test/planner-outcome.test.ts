// @ts-nocheck -- use the shared direct-mode forge and OpenHands doubles.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { loadConfig } from '../src/config.ts';
import { JobStore } from '../src/store/jobs.ts';
import { API, ctx, env, event, fakeApi, fakeForgejo, finishAll, issue, quiet, starts } from './helpers/direct.ts';

async function startPlanner() {
  let dependencies = [issue(25, 'closed')];
  let comments = [];
  let labels = [{ name: 'ai:plan' }];
  const forge = fakeForgejo({
    ['GET ' + API + '/issues/26']: () => issue(26, 'open', { labels }),
    ['GET ' + API + '/issues/26/dependencies']: () => dependencies,
    ['GET ' + API + '/issues/26/comments']: () => comments,
    ['GET ' + API + '/pulls']: [],
    ['GET ' + API + '/labels']: [{ id: 9, name: 'ai:blocked' }],
    ['POST ' + API + '/issues/26/comments']: {},
    ['POST ' + API + '/issues/26/labels']: {},
  });
  const api = fakeApi();
  const send = (url, request) =>
    String(url).startsWith('https://forge.example/') ? forge.send(url, request) : api(url, request);
  const config = loadConfig(env({ HUMAN_LOGIN: 'marcel' }));
  const file = join(ctx.dir, 'jobs.json');
  let jobs = new JobStore(file);
  await jobs.load();
  let dispatcher = new Dispatcher(config, jobs, send, quiet, () => ctx.clock);
  await dispatcher.enqueue(event('ai:plan', 26));
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  return {
    forge,
    get jobs() {
      return jobs;
    },
    setDependencies(value) {
      dependencies = value;
    },
    setComments(value) {
      comments = value;
    },
    setLabels(value) {
      labels = value;
    },
    async finish() {
      ctx.clock += 1000;
      await finishAll(dispatcher, jobs);
    },
    async restart() {
      jobs = new JobStore(file);
      await jobs.load();
      dispatcher = new Dispatcher(config, jobs, send, quiet, () => ctx.clock);
    },
    tick: () => dispatcher.tick(),
  };
}

test('a silent planner retries once, then calls the human even after a restart', async () => {
  const run = await startPlanner();
  run.setComments([{ body: 'Old progress', created_at: new Date(ctx.clock - 120000).toISOString() }]);
  await run.finish();
  assert.equal(starts().length, 2);
  assert.deepEqual(run.forge.wrote(), []);
  await run.restart();
  await run.finish();
  await run.tick();
  assert.equal(starts().length, 2);
  assert.equal(run.jobs.list()[0].result, 'no_delivery');
  assert.deepEqual(run.forge.wrote(), ['POST /issues/26/comments', 'POST /issues/26/labels']);
});

for (const [description, arrange] of [
  ['an open sub-issue', (run) => run.setDependencies([issue(27, 'open')])],
  [
    'a fresh operator question',
    (run) =>
      run.setComments([{ body: 'Operator question: Which option?', created_at: new Date(ctx.clock).toISOString() }]),
  ],
  ['an unreadable comment list', (run) => run.setComments({ __status: 503 })],
  ['a removed planner label', (run) => run.setLabels([])],
  ['an operator hold', (run) => run.setLabels([{ name: 'ai:plan' }, { name: 'ai:hold' }])],
]) {
  test('silent-plan recovery leaves ' + description + ' alone', async () => {
    const run = await startPlanner();
    arrange(run);
    await run.finish();
    assert.equal(starts().length, 1);
    assert.deepEqual(run.forge.wrote(), []);
  });
}
