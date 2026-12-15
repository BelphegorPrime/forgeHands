// @ts-nocheck -- replay fixtures share the deliberately loose direct test helpers.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  INFRA_RETRY_DELAYS_MS,
  PROVIDER_RETRY_INTERVAL_MS,
  PROVIDER_RETRY_WINDOW_MS,
  retryInfra,
  silentModelMinutes,
} from '#src/agent/infra-failure.js';
import { ERROR_RETRY_DELAY_MS } from '#src/agent/run-states.js';
import { loadConfig } from '#src/config.js';
import { metrics } from '#src/metrics.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import {
  API,
  buildQuota,
  commentsOf,
  ctx,
  env,
  event,
  fakeApi,
  fakeForgejo,
  falling,
  quiet,
  reviewJob,
  starts,
} from './helpers/direct.ts';

const worker = () => ({
  ...reviewJob(),
  key: 'owner/hello#26:ai:ready',
  label: 'ai:ready',
  event: event('ai:ready', 26),
});
const metric = (name) =>
  Number(
    metrics
      .render()
      .split('\n')
      .find((line) => line.startsWith(name + ' '))
      ?.split(' ')
      .at(-1) ?? 0,
  );

async function replay(makeJob = worker, state = 'error', code = 'LLMServiceUnavailableError') {
  const t = await buildQuota([{ kind: 'ConversationErrorEvent', code }]);
  const job = t.jobs.add(makeJob());
  ctx.states[job.conversation_id] = state;
  return { ...t, job };
}

test('provider failure requeues worker without charging ordinary failure budgets', async () => {
  const { dispatcher, job } = await replay();
  const names = [
    'forgehands_error_retries_total',
    'forgehands_failure_escalations_total',
    'forgehands_infra_failures_total{kind="provider"}',
  ];
  const before = names.map(metric);
  await dispatcher.tick();
  assert.equal(job.status, 'queued');
  assert.equal(job.next_try, ctx.clock + 600_000);
  assert.equal(job.retry_at, job.next_try);
  assert.equal(job.error_retry, undefined);
  assert.equal(job.infra_failures.provider, 1);
  assert.deepEqual(
    names.map((name, i) => metric(name) - before[i]),
    [0, 0, 1],
  );
});

test('clone retry migrates legacy count into infrastructure retry budget', async () => {
  const job = { ...worker(), status: 'queued', clone_retries: 2 };
  const now = 1234;
  assert.equal(await retryInfra({}, job, 'clone', now), true);
  assert.equal(job.infra_retry, 3);
  assert.equal(job.clone_retries, undefined);
  assert.equal(job.next_try, now + INFRA_RETRY_DELAYS_MS[2]);
});

test('clone retry clears legacy count when infrastructure budget is exhausted', async () => {
  const job = { ...worker(), status: 'queued', clone_retries: 3 };
  assert.equal(await retryInfra({}, job, 'clone', 1234), false);
  assert.equal(job.infra_retry, 4);
  assert.equal(job.clone_retries, undefined);
});

test('provider retry does not add a pull request round', async () => {
  const { dispatcher, jobs, job } = await replay(() => ({
    ...reviewJob(),
    label: 'ai:changes',
    key: 'owner/hello#26:ai:changes',
  }));
  const rounds = dispatcher.rounds(job.event);
  assert.equal(rounds, 1);
  await dispatcher.tick();
  assert.equal(job.status, 'queued');
  assert.equal(dispatcher.rounds(job.event), rounds);
  assert.deepEqual(
    jobs.list().map(({ id }) => id),
    [job.id],
  );
});

for (const state of ['error', 'finished']) {
  test(`provider failure in ${state} review skips verdict and handover`, async () => {
    const { dispatcher, forgejo, job } = await replay(reviewJob, state);
    await dispatcher.tick();
    assert.equal(job.infra_retry, 1);
    assert.equal(job.verdict_retry, undefined);
    assert.deepEqual(forgejo.wrote(), []);
  });
}

test('a provider failure after the three retries is retried every two hours and hands over once its seven days are over', async () => {
  const { dispatcher, job } = await replay();
  const reasons = [];
  dispatcher.markForHuman = async (_event, _text, reason) => {
    reasons.push(reason);
  };
  // The hand-over records the block with the tier of the job's route, so that the release can check it later.
  const recorded = [];
  dispatcher.providerBlocks = {
    watermark: async () => 0,
    record: async (_job, tier) => {
      recorded.push(tier);
      return true;
    },
    sweep: async () => false,
  };
  for (const delay of INFRA_RETRY_DELAYS_MS) {
    await dispatcher.tick();
    assert.equal(job.next_try, ctx.clock + delay);
    assert.deepEqual(reasons, []);
    ctx.clock = job.next_try;
    await dispatcher.tick();
    assert.equal(job.status, 'running');
    ctx.states[job.conversation_id] = 'error';
  }
  await dispatcher.tick();
  assert.equal(job.status, 'queued');
  assert.equal(job.next_try, ctx.clock + PROVIDER_RETRY_INTERVAL_MS);
  assert.deepEqual(reasons, []);
  ctx.clock = job.next_try;
  await dispatcher.tick();
  assert.equal(job.status, 'running');
  ctx.states[job.conversation_id] = 'error';
  job.infra_since = ctx.clock - PROVIDER_RETRY_WINDOW_MS;
  await dispatcher.tick();
  await dispatcher.tick();
  assert.equal(job.status, 'failed');
  assert.equal(job.result, 'error');
  assert.equal(job.infra_retry, 5);
  assert.deepEqual(reasons, ['infrastructure']);
  assert.deepEqual(recorded, ['free']);
});

// A released provider block starts its job again on the next tick: the release runs in the dispatch pass after the start, so the job waits one tick.
test('a released provider block starts its job again on the next tick', async () => {
  const labels = [{ id: 86, name: 'ai:blocked' }];
  const timeline = [];
  const entry = (id, body, login) => ({
    id,
    type: 'label',
    body,
    created_at: new Date(ctx.clock).toISOString(),
    label: { id: 86, name: 'ai:blocked' },
    user: { login },
  });
  const t = await buildQuota([], 'jobs.json', {
    ['GET /api/v1/user']: { login: 'ForgeHands' },
    ['GET ' + API + '/issues/26/timeline']: (u) => (u.searchParams.get('page') === '1' ? timeline : []),
    ['GET ' + API + '/issues/26/labels']: () => labels,
    ['DELETE ' + API + '/issues/26/labels/86']: () => {
      labels.length = 0;
      timeline.push(entry(timeline.length + 1, '', 'ForgeHands'));
      return {};
    },
  });
  const { dispatcher, jobs } = t;
  // The job ran out of provider retries; its hand-over added the blocked label and the run watcher records the block.
  const job = jobs.add({
    ...worker(),
    status: 'failed',
    result: 'error',
    attempts: 0,
    infra_retry: 5,
    infra_kind: 'provider',
  });
  const mark = await dispatcher.providerBlocks.watermark(job);
  timeline.push(entry(timeline.length + 1, '1', 'ForgeHands'));
  labels.push({ id: 86, name: 'ai:blocked' });
  assert.equal(await dispatcher.providerBlocks.record(job, 'free', mark), true);
  // The tier recovers after the block was set; the breaker itself has its own tests.
  ctx.clock += 60000;
  const recoveredAt = ctx.clock - 1000;
  dispatcher.providerBreaker.recoveryClosedAt = () => recoveredAt;

  await dispatcher.tick();
  assert.equal(job.status, 'queued');
  assert.equal(job.infra_retry, 0);
  assert.deepEqual(labels, []);
  assert.equal(starts().length, 0, 'the release itself starts nothing');

  await dispatcher.tick();
  assert.equal(job.status, 'running');
  assert.equal(starts().length, 1);
});

test('unknown error still uses the ordinary retry', async () => {
  const { dispatcher, job } = await replay(worker, 'error', 'UnknownError');
  dispatcher.config = { ...dispatcher.config, errorRetries: 1 };
  await dispatcher.tick();
  assert.equal(job.error_retry, 1);
  assert.equal(job.infra_retry, undefined);
  assert.equal(job.next_try, ctx.clock + ERROR_RETRY_DELAY_MS);
});

const silenceNow = Date.parse('2026-01-01T12:00:00.000Z');
const minutesAgo = (minutes) => new Date(silenceNow - minutes * 60_000).toISOString();

test('silent model: newest ObservationEvent 25 minutes old gives 25', () => {
  assert.equal(
    silentModelMinutes([{ kind: 'ObservationEvent', timestamp: minutesAgo(25) }], silenceNow - 60 * 60_000, silenceNow),
    25,
  );
});

test('silent model: no events and runStart 25 minutes ago gives 25', () => {
  assert.equal(silentModelMinutes([], silenceNow - 25 * 60_000, silenceNow), 25);
});

test('silent model: newest ActionEvent 25 minutes old gives null', () => {
  assert.equal(
    silentModelMinutes([{ kind: 'ActionEvent', timestamp: minutesAgo(25) }], silenceNow - 60 * 60_000, silenceNow),
    null,
  );
});

test('silent model: newest ObservationEvent 10 minutes old gives null', () => {
  assert.equal(
    silentModelMinutes([{ kind: 'ObservationEvent', timestamp: minutesAgo(10) }], silenceNow - 60 * 60_000, silenceNow),
    null,
  );
});

test('silent model: newest agent MessageEvent 25 minutes old gives null', () => {
  assert.equal(
    silentModelMinutes(
      [{ kind: 'MessageEvent', source: 'agent', timestamp: minutesAgo(25) }],
      silenceNow - 60 * 60_000,
      silenceNow,
    ),
    null,
  );
});

test('silent model: timestamp older than runStart is ignored', () => {
  assert.equal(
    silentModelMinutes([{ kind: 'ObservationEvent', timestamp: minutesAgo(60) }], silenceNow - 5 * 60_000, silenceNow),
    null,
  );
});

test('silent model: unparsable timestamp does not throw', () => {
  assert.equal(
    silentModelMinutes([{ kind: 'ObservationEvent', timestamp: 'not-a-date' }], silenceNow - 25 * 60_000, silenceNow),
    25,
  );
});

async function buildSilentFallback(events) {
  const config = loadConfig(env(falling()));
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const api = fakeApi();
  const forgejo = fakeForgejo({});
  const send = async (url, request) => {
    const target = new URL(url);
    if (target.origin === 'https://forge.example') return forgejo.send(url, request);
    if (target.pathname.endsWith('/events/search')) return Response.json({ items: events });
    return api(url, request);
  };
  return { config, jobs, dispatcher: createDispatcher(config, jobs, send, quiet, () => ctx.clock) };
}
async function runningWorker(events, resumed = false, { minutes = 30, build = buildQuota } = {}) {
  const t = await build(events);
  ctx.clock = silenceNow;
  const job = t.jobs.add({
    ...worker(),
    started: ctx.clock - minutes * 60_000,
    ...(resumed ? { resumed_at: ctx.clock - 5 * 60_000 } : {}),
  });
  ctx.states[job.conversation_id] = 'running';
  return { ...t, job, pausePath: '/api/conversations/' + job.conversation_id + '/pause' };
}

test('model silent after an LLM call is requeued as a provider retry', async () => {
  const { dispatcher, job, forgejo, pausePath } = await runningWorker([
    { kind: 'ObservationEvent', timestamp: minutesAgo(25) },
  ]);
  const rounds = dispatcher.rounds(job.event);
  const failures = 'forgehands_infra_failures_total{kind="provider"}';
  const before = metric(failures);
  await dispatcher.tick();
  assert.equal(ctx.calls.filter(({ method, path }) => method === 'POST' && path === pausePath).length, 1);
  assert.equal(job.status, 'queued');
  assert.equal(job.next_try, ctx.clock + INFRA_RETRY_DELAYS_MS[0]);
  assert.equal(job.conversation_id, undefined);
  assert.equal(job.infra_failures.provider, 1);
  assert.equal(dispatcher.rounds(job.event), rounds);
  assert.equal(metric(failures) - before, 1);
  assert.deepEqual(commentsOf(forgejo), []);
  assert.deepEqual(forgejo.wrote(), []);
});

test('recently resumed model is not read for silence or paused', async () => {
  const { dispatcher, job, pausePath } = await runningWorker([], true);
  const read = dispatcher.api.bind(dispatcher);
  let eventReads = 0;
  dispatcher.api = async (...args) => {
    if (args[1].includes('/events/search')) eventReads++;
    return read(...args);
  };
  await dispatcher.tick();
  assert.equal(eventReads, 0);
  assert.equal(
    ctx.calls.some(({ path }) => path === pausePath),
    false,
  );
  assert.equal(job.status, 'running');
  assert.equal(job.infra_failures, undefined);
});

test('failed or malformed event reads never count as silence', async () => {
  for (const events of [null, { kind: 'ObservationEvent' }, [{ kind: 'ObservationEvent', timestamp: 'invalid' }]]) {
    const { dispatcher, job, pausePath } = await runningWorker(events);
    await dispatcher.tick();
    assert.equal(
      ctx.calls.some(({ path }) => path === pausePath),
      false,
    );
    assert.equal(job.status, 'running');
    assert.equal(job.infra_failures, undefined);
  }
});

test('a failed pause still requeues the silent model as a provider retry', async () => {
  const { dispatcher, job, pausePath } = await runningWorker([]);
  const api = dispatcher.api.bind(dispatcher);
  let attempts = 0;
  dispatcher.api = async (...args) => {
    if (args[0] === 'POST' && args[1] === pausePath) {
      attempts++;
      return Response.json({}, { status: 503 });
    }
    return api(...args);
  };
  await dispatcher.tick();
  assert.equal(attempts, 1);
  assert.equal(job.status, 'queued');
  assert.equal(job.conversation_id, undefined);
  assert.equal(job.infra_failures.provider, 1);
});

test('a pause that throws is logged and still requeues the silent model', async (t) => {
  const { dispatcher, job, pausePath } = await runningWorker([]);
  const api = dispatcher.api.bind(dispatcher);
  const errorCalls = [];
  t.mock.method(quiet, 'error', (...args) => errorCalls.push(args));
  dispatcher.api = async (...args) => {
    if (args[0] === 'POST' && args[1] === pausePath) throw new Error('connection reset');
    return api(...args);
  };
  await dispatcher.tick();
  assert.equal(job.status, 'queued');
  assert.equal(job.infra_failures.provider, 1);
  assert.ok(errorCalls.some(([message]) => message.startsWith('could not pause silent ')));
});

test('a pause that is accepted while the conversation still runs does not block the provider retry', async () => {
  const { dispatcher, job, pausePath } = await runningWorker([]);
  await dispatcher.tick();
  assert.ok(ctx.calls.some(({ method, path }) => method === 'POST' && path === pausePath));
  assert.equal(job.status, 'queued');
  assert.equal(job.infra_failures.provider, 1);
});

test('run with no event 25 minutes after its start is requeued as a provider retry', async () => {
  const { dispatcher, job, pausePath } = await runningWorker([], false, { minutes: 25 });
  await dispatcher.tick();
  assert.equal(ctx.calls.filter(({ method, path }) => method === 'POST' && path === pausePath).length, 1);
  assert.equal(job.status, 'queued');
  assert.equal(job.infra_failures.provider, 1);
});

for (const [name, kind, age] of [
  ['run waiting on a long command is not touched before MAX_RUN_MINUTES', 'ActionEvent', 25],
  ['model silent for less than the limit keeps running', 'ObservationEvent', 10],
]) {
  test(name, async () => {
    const { dispatcher, job, pausePath } = await runningWorker([{ kind, timestamp: minutesAgo(age) }]);
    const api = dispatcher.api.bind(dispatcher);
    let eventReads = 0;
    dispatcher.api = (...args) => {
      if (args[0] === 'GET' && args[1].includes('/events/search')) eventReads++;
      return api(...args);
    };
    await dispatcher.tick();
    assert.equal(eventReads, 1);
    assert.ok(ctx.calls.every(({ method, path }) => method !== 'POST' || path !== pausePath));
    assert.equal(job.status, 'running');
    assert.equal(job.infra_failures, undefined);
  });
}
test('a failed event read keeps an old running job out of the silence branch', async () => {
  const { dispatcher, job, pausePath } = await runningWorker(null);
  await dispatcher.tick();
  assert.equal(job.status, 'running');
  assert.ok(job.conversation_id);
  assert.equal(
    ctx.calls.some(({ path }) => path === pausePath),
    false,
  );
  assert.equal(job.infra_failures, undefined);
});

test('a silent model uses the extended provider retry window', async (t) => {
  const run = await runningWorker([{ kind: 'ObservationEvent', timestamp: minutesAgo(25) }]);
  run.job.infra_retry = INFRA_RETRY_DELAYS_MS.length;
  run.job.infra_since = ctx.clock - 24 * 60 * 60_000;
  const { dispatcher, job, forgejo } = run;
  const errorCalls = [];
  t.mock.method(quiet, 'error', (...args) => errorCalls.push(args));
  const rounds = dispatcher.rounds(job.event);
  const failures = 'forgehands_infra_failures_total{kind="provider"}';
  const before = metric(failures);

  await dispatcher.tick();

  assert.equal(job.status, 'queued');
  assert.equal(job.conversation_id, undefined);
  assert.equal(job.next_try, ctx.clock + PROVIDER_RETRY_INTERVAL_MS);
  assert.equal(dispatcher.rounds(job.event), rounds);
  assert.deepEqual(forgejo.wrote(), []);
  assert.equal(metric(failures) - before, 1);
  const silentLogs = errorCalls.filter(
    ([message]) => message === `${job.key}: model silent for 25 minutes, treated as a provider failure`,
  );
  assert.equal(silentLogs.length, 1);
});

test('silent model uses the fallback route when the route has one', async () => {
  const run = await runningWorker([{ kind: 'ObservationEvent', timestamp: minutesAgo(25) }], false, {
    build: buildSilentFallback,
  });
  const { dispatcher, job, pausePath } = run;
  const api = dispatcher.api.bind(dispatcher);
  let beforeLaunch;
  dispatcher.api = (...args) => {
    if (args[0] === 'POST' && args[1] === '/api/conversations') {
      beforeLaunch = { status: job.status, conversation: job.conversation_id, nextTry: job.next_try };
    }
    return api(...args);
  };
  const failures = 'forgehands_infra_failures_total{kind="provider"}';
  const before = metric(failures);
  await dispatcher.tick();
  assert.equal(ctx.calls.filter(({ method, path }) => method === 'POST' && path === pausePath).length, 1);
  assert.deepEqual(beforeLaunch, { status: 'queued', conversation: undefined, nextTry: ctx.clock });
  const pauseIndex = ctx.calls.findIndex(({ method, path }) => method === 'POST' && path === pausePath);
  const replacementIndex = ctx.calls.findIndex(
    ({ method, path }) => method === 'POST' && path === '/api/conversations',
  );
  assert.ok(replacementIndex > pauseIndex);
  assert.equal(job.provider_fallbacks, 1);
  assert.equal(job.next_try, ctx.clock);
  assert.equal(job.infra_retry, undefined);
  assert.equal(job.infra_failures, undefined);
  assert.equal(metric(failures) - before, 1);
  assert.equal(job.status, 'running');
  assert.equal(job.fell_back, 'ai:ready-free');
});
