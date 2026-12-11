// @ts-nocheck -- replay fixtures share the deliberately loose direct test helpers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { metrics } from '../src/metrics.ts';
import {
  INFRA_RETRY_DELAYS_MS,
  PROVIDER_RETRY_INTERVAL_MS,
  PROVIDER_RETRY_WINDOW_MS,
  retryInfra,
  silentModelMinutes,
} from '../src/agent/infra-failure.ts';
import { ERROR_RETRY_DELAY_MS } from '../src/agent/run-states.ts';
import { buildQuota, ctx, event, reviewJob } from './helpers/direct.ts';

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

async function runningWorker(events, resumed = false) {
  const t = await buildQuota(events);
  ctx.clock = silenceNow;
  const job = t.jobs.add({
    ...worker(),
    started: ctx.clock - 30 * 60_000,
    ...(resumed ? { resumed_at: ctx.clock - 5 * 60_000 } : {}),
  });
  ctx.states[job.conversation_id] = 'running';
  return { ...t, job, pausePath: '/api/conversations/' + job.conversation_id + '/pause' };
}

test('a silent model is paused and sent through the provider retry path', async () => {
  const { dispatcher, job, forgejo, pausePath } = await runningWorker([
    { kind: 'ObservationEvent', timestamp: minutesAgo(25) },
  ]);
  const api = dispatcher.api.bind(dispatcher);
  dispatcher.api = async (...args) => {
    const response = await api(...args);
    if (args[0] === 'POST' && args[1] === pausePath) ctx.states[job.conversation_id] = 'paused';
    return response;
  };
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

test('a failed pause does not release a live worker or spend a provider retry', async () => {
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
  const id = job.conversation_id;
  await dispatcher.tick();
  assert.equal(attempts, 1);
  assert.equal(job.conversation_id, id);
  assert.equal(job.status, 'running');
  assert.equal(job.infra_failures, undefined);
});

test('an accepted pause that still shows a running conversation does not queue a duplicate', async () => {
  const { dispatcher, job, pausePath } = await runningWorker([]);
  const id = job.conversation_id;
  await dispatcher.tick();
  assert.ok(ctx.calls.some(({ method, path }) => method === 'POST' && path === pausePath));
  assert.equal(job.conversation_id, id);
  assert.equal(job.status, 'running');
  assert.equal(job.infra_failures, undefined);
});
