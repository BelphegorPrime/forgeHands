// @ts-nocheck -- use the shared direct-mode forge and OpenHands doubles.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { INFRA_RETRY_DELAYS_MS } from '#src/agent/infra-failure.js';
import { loadConfig } from '#src/config.js';
import { metrics } from '#src/metrics.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { buildStatus } from '#src/server/status.js';
import { JobStore } from '#src/store/jobs.js';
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

async function startPlanner({ previousWorker = false, configExtra = {}, usageSample } = {}) {
  metrics.reset();
  let dependencies = [issue(25, 'closed')];
  let comments = [];
  let labels = [{ id: 2, name: 'ai:plan' }];
  const knownLabels = [
    { id: 9, name: 'ai:blocked' },
    { id: 3, name: 'ai:ready' },
    { id: 4, name: 'ai:escalate' },
  ];
  const forge = fakeForgejo({
    ['GET /api/v1/user']: { login: 'openhands' },
    ['GET ' + API + '/issues/26']: () => issue(26, 'open', { labels }),
    ['GET ' + API + '/issues/26/dependencies']: () => dependencies,
    ['GET ' + API + '/issues/26/comments']: () => comments,
    ['GET ' + API + '/pulls']: [],
    ['GET ' + API + '/labels']: knownLabels,
    ['POST ' + API + '/issues/26/comments']: {},
    ['POST ' + API + '/issues/26/labels']: (_url, body) => {
      labels = [...labels, ...knownLabels.filter((label) => body.labels.includes(label.id))];
      return labels;
    },
    ['DELETE ' + API + '/issues/26/labels/2']: () => {
      labels = labels.filter((label) => label.id !== 2);
      return {};
    },
    ['DELETE ' + API + '/issues/26/labels/12']: () => {
      labels = labels.filter((label) => label.id !== 12);
      return {};
    },
  });
  const api = fakeApi();
  const send = async (url, request) => {
    if (String(url).startsWith('https://forge.example/')) return forge.send(url, request);
    const response = await api(url, request);
    const conversation = /^\/api\/conversations\/[^/]+$/.test(new URL(url).pathname);
    if (!usageSample || request.method !== 'GET' || !conversation || !response.ok) return response;
    const body = await response.json();
    return { ...response, json: async () => ({ ...body, ...usageSample }) };
  };
  const config = loadConfig(env({ HUMAN_LOGIN: 'marcel', ...configExtra }));
  const file = join(ctx.dir, 'jobs.json');
  let jobs = new JobStore(file);
  await jobs.load();
  if (previousWorker) {
    jobs.add({
      key: 'owner/hello#26:ai:escalate',
      label: 'ai:escalate',
      event: event('ai:escalate', 26),
      created: ctx.clock - 20000,
      started: ctx.clock - 19000,
      finished: ctx.clock - 10000,
      status: 'failed',
      result: 'timeout',
    });
  }
  let dispatcher = createDispatcher(config, jobs, send, quiet, () => ctx.clock);
  await dispatcher.enqueue(event('ai:plan', 26));
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  return {
    forge,
    status: () => buildStatus({ config, jobs, now: ctx.clock }),
    trigger: (label) => dispatcher.enqueue(event(label, 26)),
    labelWebhook: async () => {
      const current = labels.map((label) => label.name);
      const e = event(current.at(-1), 26, { label_event: true, previous_labels: jobs.getLabels('owner/hello#26') });
      return dispatcher.enqueue({ ...e, issue: { ...e.issue, labels: current } });
    },
    async timeoutWorker() {
      ctx.clock += config.maxRunMs + 1;
      await dispatcher.tick();
    },
    answer: (login, id = '100') =>
      dispatcher.onComment({
        ...event('ai:plan', 26),
        type: 'issues.commented',
        comment: { id, login },
      }),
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
    readFirstSaveOf(matches) {
      const persist = jobs.persist.bind(jobs);
      let snapshot;
      jobs.persist = async (...args) => {
        await persist(...args);
        if (snapshot || !jobs.list().some(matches)) return;
        snapshot = new JobStore(file);
        await snapshot.load();
      };
      return () => snapshot;
    },
    async restart() {
      jobs = new JobStore(file);
      await jobs.load();
      dispatcher = createDispatcher(config, jobs, send, quiet, () => ctx.clock);
    },
    tick: () => dispatcher.tick(),
  };
}

test('the first saved planner retry also finishes the original attempt', async (t) => {
  const run = await startPlanner();
  t.mock.timers.enable({ apis: ['Date'], now: ctx.clock });
  const original = run.jobs.attempts[0];
  const conversationId = original.conversationId;
  assert.equal(original.finishedAt, null);
  ctx.costs[conversationId] = 0.125;
  const readSnapshot = run.readFirstSaveOf((job) => job.status === 'queued' && job.delivery_retry === 1);
  const finishedAt = ctx.clock + 1000;

  await run.finish();

  const snapshot = readSnapshot();
  assert.ok(snapshot, 'the first queued retry was persisted');
  const queued = snapshot.list().find((job) => job.key === original.jobKey);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.delivery_retry, 1);
  assert.equal(queued.conversation_id, undefined);
  assert.equal(snapshot.attempts.length, 1);
  const [attempt] = snapshot.attempts;
  assert.equal(attempt.jobKey, original.jobKey);
  assert.equal(attempt.conversationId, conversationId);
  assert.equal(attempt.finishedAt, finishedAt);
  assert.equal(attempt.terminalReason, 'no_delivery');
  assert.equal(attempt.costAmount, 0.125);
  assert.equal(run.jobs.attempts.length, 2);
  assert.notEqual(run.jobs.attempts[1].conversationId, conversationId);
  assert.equal(run.jobs.attempts[1].finishedAt, null);
});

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

const cloneBlocker =
  '*This comment was created by an AI agent (OpenHands) on behalf of marcel.*\n\n' +
  'Planning is blocked. The clone failed on all three attempts.';
const providerBlocker = 'Planning is blocked: the model provider could not be reached.';
const plannerComment = (body, login = 'openhands', at = ctx.clock, id = 1) => ({
  id,
  user: { login },
  body,
  created_at: new Date(at).toISOString(),
});

const operatorQuestion =
  '*This comment was created by an AI agent (OpenHands) on behalf of marcel.*\n\n' +
  'Operator question:\nWhich option do you want? My proposed default is A.';

for (const [result, message] of [
  ['plan_question', operatorQuestion],
  ['plan_back_to_worker', 'No split needed.\nThis fits in one change.'],
]) {
  test('the first ' + result + ' save includes the original planner attempt and observed usage', async (t) => {
    const run = await startPlanner({
      usageSample: {
        agent: { llm: { model: 'example/requested' } },
        stats: {
          usage_to_metrics: {
            sample: {
              accumulated_token_usage: {
                prompt_tokens: 12,
                completion_tokens: 4,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                reasoning_tokens: 0,
              },
              accumulated_cost: 0,
            },
          },
        },
      },
    });
    t.mock.timers.enable({ apis: ['Date'], now: ctx.clock });
    const [original] = run.jobs.attempts;
    assert.equal(original.finishedAt, null);
    const readSnapshot = run.readFirstSaveOf((job) => job.key === original.jobKey && job.result === result);
    const finishedAt = ctx.clock + 1000;
    run.setComments([plannerComment(message)]);
    await run.finish();

    const snapshot = readSnapshot();
    assert.ok(snapshot, 'the first planner outcome was persisted');
    assert.equal(snapshot.list().find((job) => job.key === original.jobKey)?.result, result);
    assert.equal(snapshot.attempts.length, 1);
    const [attempt] = snapshot.attempts;
    assert.equal(attempt.jobKey, original.jobKey);
    assert.equal(attempt.conversationId, original.conversationId);
    assert.equal(attempt.finishedAt, finishedAt);
    assert.equal(attempt.terminalReason, 'finished');
    assert.equal(attempt.requestedModel, 'example/requested');
    assert.equal(attempt.actualModel, null);
    assert.equal(attempt.actualProvider, null);
    assert.deepEqual(attempt.tokens, { prompt: 12, completion: 4, cache_read: 0, cache_write: 0, reasoning: 0 });
    assert.equal(attempt.costAmount, 0);
    assert.equal(attempt.costCurrency, null);
  });
}

test('a planner question survives a restart and only the operator can restart it', async () => {
  const run = await startPlanner();
  run.setComments([plannerComment(operatorQuestion)]);
  await run.finish();
  assert.equal(starts().length, 1);
  assert.equal(run.jobs.list()[0].result, 'plan_question');
  assert.deepEqual(run.forge.wrote(), []);
  assert.deepEqual(metrics.read('forgehands_planner_outcomes_total'), [{ labels: { outcome: 'question' }, value: 1 }]);
  await run.restart();
  const waiting = run.status().waiting_for_human;
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].reason, 'plan_question');
  assert.equal(waiting[0].issue, 26);
  assert.doesNotMatch(JSON.stringify(run.status()), /Which option/);
  assert.equal(await run.answer('somebody-else'), 'not_the_human');
  assert.equal(run.status().waiting_for_human.length, 1);
  ctx.clock += 1000;
  assert.equal(await run.answer('marcel'), 'queued');
  await run.tick();
  assert.equal(starts().length, 2, 'the operator answer starts the planner again');
  assert.equal(await run.answer('marcel'), 'duplicate_comment');
  assert.equal(run.status().waiting_for_human.length, 0);
  assert.equal(run.jobs.list().at(-1).event.plan_answer, true);
  await run.finish();
});

test('a hold hides the question and prevents restarting it on an operator answer', async () => {
  const run = await startPlanner();
  run.setComments([plannerComment(operatorQuestion)]);
  await run.finish();
  run.setLabels([{ name: 'ai:plan' }, { name: 'ai:hold' }]);
  run.jobs.setLabels('owner/hello#26', ['ai:plan', 'ai:hold'], ctx.clock);
  assert.equal(run.status().waiting_for_human.length, 0);
  assert.equal(await run.answer('marcel'), 'plan_stopped');
  await run.tick();
  assert.equal(starts().length, 1, 'the held planner is not started again by the operator answer');
  assert.equal(run.jobs.list().length, 1);
  run.jobs.markClosed('owner/hello#26');
  run.jobs.setLabels('owner/hello#26', ['ai:plan'], ctx.clock);
  await run.tick();
  assert.equal(starts().length, 1);
  assert.equal(run.status().waiting_for_human.length, 0);
});

for (const [name, comments] of [
  ['another author', () => [plannerComment(operatorQuestion, 'stranger')]],
  ['an old marker', () => [plannerComment(operatorQuestion, 'openhands', ctx.clock - 1000)]],
  ['a quoted marker', () => [plannerComment('> Operator question:\n> Which option?')]],
  ['an indented marker', () => [plannerComment('    Operator question:\n    Which option?')]],
  ['an empty marker', () => [plannerComment('Operator question:')]],
  [
    'a superseded marker',
    () => [plannerComment(operatorQuestion), plannerComment('Work in progress.', 'openhands', ctx.clock, 2)],
  ],
]) {
  test('a planner does not surface ' + name, async () => {
    const run = await startPlanner();
    run.setComments(comments());
    await run.finish();
    assert.equal(run.status().waiting_for_human.length, 0);
    assert.deepEqual(metrics.read('forgehands_planner_outcomes_total'), []);
  });
}

for (const [kind, message] of [
  ['clone', cloneBlocker],
  ['provider', providerBlocker],
]) {
  test(
    'a finished planner retries a confirmed ' + kind + ' blocker with shared backoff and durable telemetry',
    async (t) => {
      const run = await startPlanner();
      t.mock.timers.enable({ apis: ['Date'], now: ctx.clock });
      const [original] = run.jobs.attempts;
      ctx.costs[original.conversationId] = 0.125;
      const readSnapshot = run.readFirstSaveOf((job) => job.status === 'queued' && job.infra_retry === 1);
      const finishedAt = ctx.clock + 1000;
      run.setComments([plannerComment(message)]);
      await run.finish();
      const snapshot = readSnapshot();
      assert.ok(snapshot, 'the first infrastructure retry was persisted');
      const [savedJob] = snapshot.list();
      assert.equal(savedJob.conversation_id, undefined);
      assert.equal(savedJob.infra_kind, kind);
      assert.equal(snapshot.attempts.length, 1);
      const [attempt] = snapshot.attempts;
      assert.equal(attempt.jobKey, original.jobKey);
      assert.equal(attempt.conversationId, original.conversationId);
      assert.equal(attempt.finishedAt, finishedAt);
      assert.equal(attempt.terminalReason, 'error');
      assert.equal(attempt.infrastructureKind, kind);
      assert.equal(attempt.costAmount, 0.125);
      assert.equal(run.jobs.attempts[0].terminalReason, 'error', 'late finalization must not replace the error');
      const [job] = run.jobs.list();
      assert.equal(job.status, 'queued');
      assert.equal(job.infra_kind, kind);
      assert.equal(job.infra_retry, 1);
      assert.equal(job.next_try, ctx.clock + INFRA_RETRY_DELAYS_MS[0]);
      assert.equal(job.delivery_retry, undefined);
      assert.deepEqual(run.forge.wrote(), []);
      assert.deepEqual(metrics.read('forgehands_planner_outcomes_total'), [{ labels: { outcome: 'retry' }, value: 1 }]);
      await run.restart();
      ctx.clock += INFRA_RETRY_DELAYS_MS[0];
      await run.tick();
      assert.equal(starts().length, 2);
      await run.finish();
      assert.equal(run.jobs.list()[0].infra_retry, 1, 'a previous-run report must not spend another infra retry');
    },
  );
}

test('the last clone retry is not bypassed by successful conversation status', async () => {
  const run = await startPlanner();
  run.jobs.list()[0].infra_retry = INFRA_RETRY_DELAYS_MS.length;
  run.setComments([plannerComment(cloneBlocker)]);
  await run.finish();
  assert.equal(run.jobs.list()[0].status, 'failed');
  assert.equal(run.jobs.list()[0].result, 'error');
  assert.deepEqual(run.forge.wrote(), ['POST /issues/26/comments', 'POST /issues/26/labels']);
  assert.deepEqual(metrics.read('forgehands_planner_outcomes_total'), []);
});

for (const [description, arrange] of [
  ['another author', (run) => run.setComments([plannerComment(cloneBlocker, 'marcel')])],
  ['a stale comment', (run) => run.setComments([plannerComment(cloneBlocker, 'openhands', ctx.clock - 1000)])],
  [
    'a later recovery note',
    (run) =>
      run.setComments([plannerComment('Checkout now works.', 'openhands', ctx.clock, 2), plannerComment(cloneBlocker)]),
  ],
  [
    'an indeterminate outcome',
    (run) => run.setComments([plannerComment('Planning is blocked by a product decision.')]),
  ],
  ['a quoted example', (run) => run.setComments([plannerComment('> ' + cloneBlocker)])],
  [
    'an open dependency',
    (run) => {
      run.setDependencies([issue(27, 'open')]);
      run.setComments([plannerComment(cloneBlocker)]);
    },
  ],
  [
    'an operator hold',
    (run) => {
      run.setLabels([{ name: 'ai:plan' }, { name: 'ai:hold' }]);
      run.setComments([plannerComment(cloneBlocker)]);
    },
  ],
]) {
  test('planner infrastructure retry ignores ' + description, async () => {
    const run = await startPlanner();
    arrange(run);
    await run.finish();
    assert.equal(run.jobs.list()[0].infra_retry, undefined);
    assert.deepEqual(run.forge.wrote(), []);
    if (description === 'an open dependency')
      assert.deepEqual(metrics.read('forgehands_planner_outcomes_total'), [{ labels: { outcome: 'split' }, value: 1 }]);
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
  let dispatcher = createDispatcher(config, jobs, send, quiet, () => ctx.clock);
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
      dispatcher = createDispatcher(config, jobs, send, quiet, () => ctx.clock);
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

for (const [description, previousWorker, label, labelId] of [
  ['the configured default worker', false, 'ai:ready', 3],
  ['the previous worker', true, 'ai:escalate', 4],
]) {
  test('a trusted no-split report queues ' + description + ' and removes the planner label', async () => {
    const run = await startPlanner({ previousWorker, configExtra: { RESUME_ATTEMPTS: '0' } });
    run.setComments([plannerComment('No split needed.\nThis fits in one change.')]);
    await run.finish();
    assert.equal(run.jobs.list().find((job) => job.label === 'ai:plan').result, 'plan_back_to_worker');
    assert.equal(run.jobs.list().at(-1).label, label);
    assert.deepEqual(run.jobs.getLabels('owner/hello#26'), [label]);
    assert.deepEqual(run.forge.wrote(), ['POST /issues/26/labels', 'DELETE /issues/26/labels/2']);
    assert.deepEqual(run.forge.calls.find((call) => call.method === 'POST').body, { labels: [labelId] });
    assert.deepEqual(metrics.read('forgehands_planner_outcomes_total'), [
      { labels: { outcome: 'back_to_worker' }, value: 1 },
    ]);
    await run.restart();
    await run.labelWebhook();
    await run.tick();
    assert.equal(starts().length, 2);
    assert.equal(run.jobs.list().filter((job) => job.label === label).length, previousWorker ? 2 : 1);
    await run.timeoutWorker();
    assert.equal(run.jobs.list().filter((job) => job.label === 'ai:plan').length, 1);
  });
}

for (const [description, labels] of [
  ['a stranger says no split'],
  ['a quotation says no split'],
  [
    'the issue has been held',
    [
      { id: 2, name: 'ai:plan' },
      { id: 7, name: 'ai:hold' },
    ],
  ],
  [
    'another worker route is already set',
    [
      { id: 2, name: 'ai:plan' },
      { id: 3, name: 'ai:ready' },
    ],
  ],
]) {
  test('a no-split report does not relabel when ' + description, async () => {
    const run = await startPlanner();
    run.setComments([
      plannerComment(
        description.includes('quotation') ? '> No split needed.' : 'No split needed.',
        description.includes('stranger') ? 'not-openhands' : 'openhands',
      ),
    ]);
    if (labels) run.setLabels(labels);
    await run.finish();
    assert.equal(starts().length, 1);
    assert.deepEqual(run.forge.wrote(), []);
  });
}

test('a planner that sets the release label on its ticket has it taken off again', async () => {
  const run = await startPlanner();
  run.setLabels([
    { id: 2, name: 'ai:plan' },
    { id: 12, name: 'release' },
  ]);
  run.setComments([plannerComment('No split needed.\nThis fits in one change.')]);
  await run.finish();
  assert.ok(run.forge.wrote().includes('DELETE /issues/26/labels/12'));
  assert.equal(
    run.forge.calls.filter((call) => call.method === 'DELETE' && call.path.endsWith('/labels/12')).length,
    1,
  );
});

test('a release-suggested label on a planner ticket starts no run and ForgeHands writes nothing for a suggestion', async () => {
  const run = await startPlanner();
  run.setDependencies([issue(27, 'open')]);
  run.setLabels([
    { id: 2, name: 'ai:plan' },
    { id: 13, name: 'release-suggested' },
  ]);
  run.setComments([
    plannerComment('Release suggestion: release minor\nReason: the status page gets a new optional switch.'),
  ]);
  await run.finish();
  await run.labelWebhook();
  await run.tick();
  assert.equal(starts().length, 1);
  assert.deepEqual(run.forge.wrote(), []);
});
