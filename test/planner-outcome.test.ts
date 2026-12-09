// @ts-nocheck -- use the shared direct-mode forge and OpenHands doubles.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { loadConfig } from '../src/config.ts';
import { JobStore } from '../src/store/jobs.ts';
import {
  API,
  ctx,
  env,
  event,
  fakeApi,
  fakeForgejo,
  finishAll,
  issue,
  quiet,
  starts,
  webhook,
} from './helpers/direct.ts';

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

async function exhaustWorker({ dependencies = [], state = 'max_iterations', changeIssue = (value) => value } = {}) {
  const worker = { id: 8, name: 'ai:ready' };
  const planner = { id: 9, name: 'ai:plan' };
  let ticket = issue(26, 'open', { labels: [worker] });
  let currentDependencies = [];
  const forge = fakeForgejo({
    ['GET ' + API + '/issues/26']: () => ticket,
    ['GET ' + API + '/issues/26/dependencies']: () => currentDependencies,
    ['GET ' + API + '/issues/26/comments']: [
      { created_at: new Date(ctx.clock).toISOString(), body: 'Which option should we use?' },
    ],
    ['GET ' + API + '/pulls']: [],
    ['GET ' + API + '/labels']: [planner],
    ['POST ' + API + '/issues/26/comments']: {},
    ['DELETE ' + API + '/issues/26/labels/8']: () => {
      ticket.labels = ticket.labels.filter((entry) => entry.id !== worker.id);
      return {};
    },
    ['POST ' + API + '/issues/26/labels']: (_, body) => {
      assert.deepEqual(body.labels, [planner.id]);
      ticket.labels.push(planner);
      return {};
    },
  });
  const api = fakeApi();
  const send = (url, request) =>
    String(url).startsWith('https://forge.example/') ? forge.send(url, request) : api(url, request);
  const config = loadConfig(env({ SPLIT_LABEL: planner.name, MAX_RUN_MINUTES: '1', RESUME_ATTEMPTS: '0' }));
  const file = join(ctx.dir, 'jobs.json');
  let jobs = new JobStore(file);
  await jobs.load();
  let dispatcher = new Dispatcher(config, jobs, send, quiet, () => ctx.clock);
  await dispatcher.enqueue(event(worker.name, 26));
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  ticket = changeIssue(ticket);
  currentDependencies = dependencies;
  const running = jobs.list('running')[0];
  if (state === 'timeout') ctx.clock += 61000;
  else ctx.states[running.conversation_id] = state;
  await dispatcher.tick();
  assert.equal(running.result, state);
  return {
    forge,
    get jobs() {
      return jobs;
    },
    finish: () => finishAll(dispatcher, jobs),
    async replayAfterRestart() {
      jobs = new JobStore(file);
      await jobs.load();
      dispatcher = new Dispatcher(config, jobs, send, quiet, () => ctx.clock);
      const hook = await webhook(config, dispatcher);
      try {
        for (const id of ['late-label', 'late-label', 'second-delivery']) {
          const result = await hook.post(26, 'label_updated', [planner.name], id);
          assert.ok(['duplicate_job', 'ignored', 'duplicate'].includes(result.status), result.status);
        }
        await dispatcher.tick();
      } finally {
        await hook.close();
      }
    },
  };
}

test('the iteration limit starts a planner without a webhook; delayed label deliveries after restart start no duplicate', async () => {
  const run = await exhaustWorker();
  assert.deepEqual(
    run.jobs.list().map((job) => job.label),
    ['ai:ready', 'ai:plan'],
  );
  assert.equal(starts().length, 2);
  assert.deepEqual(run.forge.wrote(), [
    'POST /issues/26/comments',
    'DELETE /issues/26/labels/8',
    'POST /issues/26/labels',
  ]);
  await run.finish();
  assert.equal(run.jobs.list().at(-1).status, 'done');
  await run.replayAfterRestart();
  assert.equal(run.jobs.list().length, 2);
  assert.equal(starts().length, 2);
});

test('a timed-out worker queues one planner but leaves its open dependency waiting', async () => {
  const run = await exhaustWorker({ state: 'timeout', dependencies: [issue(25, 'open')] });
  assert.equal(starts().length, 1);
  assert.equal(run.jobs.list().length, 2);
  const planner = run.jobs.list().at(-1);
  assert.equal(planner.label, 'ai:plan');
  assert.equal(planner.status, 'waiting');
  assert.deepEqual(planner.waiting_for, [25]);
});

for (const [description, changeIssue] of [
  ['a held ticket', (value) => ({ ...value, labels: [...value.labels, { id: 10, name: 'ai:hold' }] })],
  ['a blocked ticket', (value) => ({ ...value, labels: [...value.labels, { id: 10, name: 'ai:blocked' }] })],
  ['an operator ticket', (value) => ({ ...value, labels: [...value.labels, { id: 10, name: 'needs:operator' }] })],
  ['a closed ticket', (value) => ({ ...value, state: 'closed' })],
  ['a ticket with its worker label removed', (value) => ({ ...value, labels: [] })],
]) {
  test('the worker-to-planner handoff leaves ' + description + ' alone', async () => {
    const run = await exhaustWorker({ changeIssue });
    assert.equal(starts().length, 1);
    assert.deepEqual(run.forge.wrote(), []);
  });
}
