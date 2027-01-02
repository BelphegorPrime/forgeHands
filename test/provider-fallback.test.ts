// @ts-nocheck -- replay fixtures share the deliberately loose direct test helpers.
// A provider failure on a tier whose route has fallback_to holds that tier and restarts the job on the fallback route at once.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyControl } from '#src/agent/control.js';
import { PROVIDER_FALLBACK_HOLD_MS, PROVIDER_FALLBACK_LIMIT } from '#src/agent/run-watcher.js';
import { loadConfig } from '#src/config.js';
import { metrics } from '#src/metrics.js';
import { parseFactoryProfiles } from '#src/runtime/config/factory-profiles.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { CheckRegistry } from '#src/runtime/extensions.js';
import { breakersSection } from '#src/server/status/breakers.js';
import { JobStore } from '#src/store/jobs.js';
import { ctx, env, event, FREE, fakeApi, fakeForgejo, falling, quiet, WORKER } from './helpers/direct.ts';

const unavailable = [
  { kind: 'ConversationErrorEvent', code: 'LLMServiceUnavailableError', detail: 'Maximum combo retry limit reached' },
];

async function build(extra = {}, route = {}, free = {}) {
  const config = loadConfig(env(falling(extra, route, free)));
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const api = fakeApi();
  const forgejo = fakeForgejo({});
  const send = async (url, request) => {
    const u = new URL(url);
    if (String(url).startsWith('https://forge.example/')) return forgejo.send(url, request);
    if (u.pathname.endsWith('/events/search'))
      return { ok: true, status: 200, json: async () => ({ items: unavailable }) };
    return api(url, request);
  };
  return { config, jobs, dispatcher: createDispatcher(config, jobs, send, quiet, () => ctx.clock) };
}
const running = (jobs, extra = {}) =>
  jobs.add({
    key: 'owner/hello#26:ai:ready',
    label: 'ai:ready',
    status: 'running',
    created: ctx.clock,
    started: ctx.clock,
    conversation_id: 'conv-1',
    event: event('ai:ready', 26),
    ...extra,
  });
const profileOf = (call) =>
  JSON.stringify(call.body ?? '').match(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}/g) ?? [];

test('a provider failure on the own tier holds it and restarts on the fallback route without spending a retry', async () => {
  const { jobs, dispatcher } = await build();
  const job = running(jobs);
  ctx.states['conv-1'] = 'error';
  await dispatcher.tick();
  assert.equal(dispatcher.scheduler.cooldowns.get('cheap'), ctx.clock + PROVIDER_FALLBACK_HOLD_MS);
  assert.equal(job.infra_retry, undefined);
  assert.equal(job.provider_fallbacks, 1);
  await dispatcher.tick();
  assert.equal(job.status, 'running');
  assert.equal(job.fell_back, 'ai:ready-free');
  const start = ctx.calls.filter((c) => c.method === 'POST' && c.path.startsWith('/api/conversations')).at(-1);
  assert.ok(profileOf(start).includes(FREE) || JSON.stringify(start).includes(FREE));
});

test('a provider failure does not move the run to a fallback tier its factory profile forbids', async () => {
  const { config, jobs, dispatcher } = await build();
  config.factoryProfiles = parseFactoryProfiles(
    {
      profiles: [{ id: 'standard', version: 1, allowed_tiers: ['cheap'] }],
      factories: [{ repository: 'owner/hello', profile: 'standard' }],
    },
    new CheckRegistry(),
  );
  const job = running(jobs);
  ctx.states['conv-1'] = 'error';
  await dispatcher.tick();
  assert.equal(job.provider_fallbacks, undefined);
  assert.equal(job.infra_retry, 1, 'it is an ordinary infrastructure retry on the own tier');
});

test('a failure on the fallback route uses the ordinary infrastructure retry', async () => {
  const { jobs, dispatcher } = await build();
  const job = running(jobs, { fell_back: 'ai:ready-free' });
  ctx.states['conv-1'] = 'error';
  await dispatcher.tick();
  assert.equal(job.status, 'queued');
  assert.equal(job.infra_retry, 1);
  assert.equal(dispatcher.scheduler.cooldowns.get('cheap'), undefined);
});

test('no fallback when the fallback tier is held too', async () => {
  const { jobs, dispatcher } = await build();
  dispatcher.scheduler.cooldowns.set('free', ctx.clock + 60000);
  const job = running(jobs);
  ctx.states['conv-1'] = 'error';
  await dispatcher.tick();
  assert.equal(job.infra_retry, 1);
  assert.equal(job.provider_fallbacks, undefined);
});

test('a route without fallback_to keeps the ordinary retry', async () => {
  const { jobs, dispatcher } = await build({}, { fallback_to: undefined });
  const job = running(jobs);
  ctx.states['conv-1'] = 'error';
  await dispatcher.tick();
  assert.equal(job.infra_retry, 1);
  assert.equal(dispatcher.scheduler.cooldowns.get('cheap'), undefined);
});

test('the moves are capped per job', async () => {
  const { jobs, dispatcher } = await build();
  const job = running(jobs, { provider_fallbacks: PROVIDER_FALLBACK_LIMIT });
  ctx.states['conv-1'] = 'error';
  await dispatcher.tick();
  assert.equal(job.infra_retry, 1);
});

test('a fallback on the same tier is no fallback: ordinary retry, no move, no hold', async () => {
  const { jobs, dispatcher } = await build({}, {}, { tier: 'cheap' });
  const job = running(jobs);
  ctx.states['conv-1'] = 'error';
  await dispatcher.tick();
  assert.equal(job.infra_retry, 1);
  assert.equal(job.provider_fallbacks, undefined);
  assert.equal(dispatcher.scheduler.cooldowns.get('cheap'), undefined);
});
// ---- provider attribution (#550): scheduler.providerHoldOf / dispatcher.scheduler.providerHoldOf, Job.provider_fell_back ----

const queuedJob = (jobs, number, extra = {}) =>
  jobs.add({
    key: 'owner/hello#' + number + ':ai:ready',
    label: 'ai:ready',
    status: 'queued',
    created: ctx.clock,
    event: event('ai:ready', number),
    ...extra,
  });
const tripCheap = async (dispatcher, jobs) => {
  const tripper = running(jobs);
  ctx.states['conv-1'] = 'error';
  await dispatcher.tick();
  return tripper;
};

test('watcher trip records provider hold; the tripping job starts on fallback and keeps attribution', async () => {
  const { jobs, dispatcher } = await build();
  const tripper = await tripCheap(dispatcher, jobs);
  // While queued with an available fallback there is no current provider window (the fallback takes over); attribution is recorded on the successful fallback start.
  assert.equal(dispatcher.scheduler.providerHoldOf(tripper, ctx.clock), undefined);
  await dispatcher.tick();
  assert.equal(tripper.status, 'running');
  assert.equal(tripper.fell_back, 'ai:ready-free');
  assert.equal(tripper.provider_fell_back, true);
  // After a successful start there is no current provider hold, though the marker stays.
  assert.equal(dispatcher.scheduler.providerHoldOf(tripper, ctx.clock), undefined);
  assert.equal(tripper.provider_fell_back, true);
});

test('another job that did not trip the outage starts on fallback and keeps provider attribution', async () => {
  const { jobs, dispatcher } = await build({ MAX_CONCURRENT_PER_TIER: '5' });
  const tripper = await tripCheap(dispatcher, jobs);
  const other = queuedJob(jobs, 27);
  // Before its start, an available fallback means no current provider window.
  assert.equal(dispatcher.scheduler.providerHoldOf(other, ctx.clock), undefined);
  await dispatcher.tick(); // starts the tripping job first (one start per pass ordering)
  await dispatcher.tick(); // then the other job on the fallback route
  const started = jobs.list('running').find((job) => job.id === other.id);
  assert.ok(started, 'the other job started on the fallback route');
  assert.equal(other.fell_back, 'ai:ready-free');
  assert.equal(other.provider_fell_back, true);
});

test('quota-only fallback sets no provider marker and gives no provider hold', async () => {
  const { jobs, dispatcher } = await build();
  dispatcher.scheduler.cooldowns.set('cheap', ctx.clock + 60000);
  const job = queuedJob(jobs, 28);
  assert.equal(dispatcher.scheduler.providerHoldOf(job, ctx.clock), undefined);
  await dispatcher.tick();
  assert.equal(job.status, 'running');
  assert.equal(job.fell_back, 'ai:ready-free');
  assert.equal(Object.hasOwn(job, 'provider_fell_back'), false);
});

test('with no available fallback a job sees only its own tier provider interval, clipped to queue eligibility', async () => {
  const { jobs, dispatcher } = await build({}, { fallback_to: undefined });
  const created = ctx.clock;
  dispatcher.scheduler.recordProviderHold('cheap', created, created + PROVIDER_FALLBACK_HOLD_MS);
  dispatcher.scheduler.cooldowns.set('cheap', created + PROVIDER_FALLBACK_HOLD_MS);
  const job = queuedJob(jobs, 29, { created: created + 120000 });
  assert.deepEqual(dispatcher.scheduler.providerHoldOf(job, created + 180000), {
    from: created + 120000,
    until: created + PROVIDER_FALLBACK_HOLD_MS,
  });
  // A retry eligibility later than creation clips the start further.
  const retrying = queuedJob(jobs, 30, { created, next_try: created + 300000, retry_at: created + 300000 });
  assert.deepEqual(dispatcher.scheduler.providerHoldOf(retrying, created + 360000), {
    from: created + 300000,
    until: created + PROVIDER_FALLBACK_HOLD_MS,
  });
});

test('an active retry or a higher-priority blocker gives no provider hold', async () => {
  const { jobs, dispatcher } = await build({}, { fallback_to: undefined });
  dispatcher.scheduler.recordProviderHold('cheap', ctx.clock, ctx.clock + PROVIDER_FALLBACK_HOLD_MS);
  dispatcher.scheduler.cooldowns.set('cheap', ctx.clock + PROVIDER_FALLBACK_HOLD_MS);
  const retrying = queuedJob(jobs, 31, { next_try: ctx.clock + 60000, retry_at: ctx.clock + 60000 });
  assert.equal(dispatcher.scheduler.providerHoldOf(retrying, ctx.clock), undefined, 'retry timer still running');
  const blocked = queuedJob(jobs, 32);
  jobs.ledgerMeta.control = {
    global: {
      scope: 'global',
      action: 'pause',
      since: new Date(ctx.clock).toISOString(),
      actor: 'CONTROL_TOKEN',
      reason: 'test',
    },
  };
  assert.equal(dispatcher.scheduler.holdOf(blocked, ctx.clock)?.reason, 'control');
  assert.equal(dispatcher.scheduler.providerHoldOf(blocked, ctx.clock), undefined, 'control blocker outranks quota');
});

test('provider hold ends on expiry or successful start even when quota outlasts the provider interval', async () => {
  const { jobs, dispatcher } = await build({}, { fallback_to: undefined });
  dispatcher.scheduler.recordProviderHold('cheap', ctx.clock, ctx.clock + 60000);
  dispatcher.scheduler.cooldowns.set('cheap', ctx.clock + 3600000);
  const job = queuedJob(jobs, 33);
  assert.deepEqual(dispatcher.scheduler.providerHoldOf(job, ctx.clock + 30000), {
    from: ctx.clock,
    until: ctx.clock + 60000,
  });
  assert.equal(dispatcher.scheduler.providerHoldOf(job, ctx.clock + 60000), undefined, 'expired at its own end');
  assert.equal(
    dispatcher.scheduler.providerHoldOf(job, ctx.clock + 120000),
    undefined,
    'still expired though quota hold lasts',
  );
  // Lookup is read-only: fresh object, no mutation of job, cooldowns or interval.
  const hold = dispatcher.scheduler.providerHoldOf(job, ctx.clock + 30000);
  hold.from = 0;
  hold.until = 0;
  assert.deepEqual(dispatcher.scheduler.providerHoldOf(job, ctx.clock + 30000), {
    from: ctx.clock,
    until: ctx.clock + 60000,
  });
  assert.equal(job.status, 'queued');
  assert.equal(dispatcher.scheduler.cooldowns.get('cheap'), ctx.clock + 3600000);
});

test('recording a hold preserves the continuous outage start and never welds an expired outage to a later one', async () => {
  const { jobs, dispatcher } = await build({}, { fallback_to: undefined });
  dispatcher.scheduler.recordProviderHold('cheap', ctx.clock, ctx.clock + 60000);
  dispatcher.scheduler.recordProviderHold('cheap', ctx.clock + 30000, ctx.clock + 120000);
  dispatcher.scheduler.cooldowns.set('cheap', ctx.clock + 120000);
  const job = queuedJob(jobs, 34);
  assert.deepEqual(dispatcher.scheduler.providerHoldOf(job, ctx.clock + 60000), {
    from: ctx.clock,
    until: ctx.clock + 120000,
  });
  // A later, separate outage does not extend the expired one backwards.
  dispatcher.scheduler.recordProviderHold('cheap', ctx.clock + 600000, ctx.clock + 900000);
  dispatcher.scheduler.cooldowns.set('cheap', ctx.clock + 900000);
  const late = queuedJob(jobs, 35, { created: ctx.clock + 600000 });
  assert.deepEqual(dispatcher.scheduler.providerHoldOf(late, ctx.clock + 660000), {
    from: ctx.clock + 600000,
    until: ctx.clock + 900000,
  });
});

test('real dispatcher publishes the durable provider outage and the exact recovery transitions', async () => {
  metrics.reset();
  const transitions = () =>
    metrics.read('forgehands_provider_breaker_transitions_total').map(({ labels, value }) => ({ ...labels, value }));
  const opened = { from: 'closed', to: 'open', tier: 'cheap', value: 1 };
  const probing = { from: 'open', to: 'half_open', tier: 'cheap', value: 1 };
  const recovered = { from: 'half_open', to: 'closed', tier: 'cheap', value: 1 };
  const { config, jobs, dispatcher } = await build({}, { fallback_to: undefined });
  const third = running(jobs, {
    key: 'owner/hello#28:ai:ready',
    conversation_id: 'outage-3',
    event: event('ai:ready', 28),
  });
  const first = running(jobs, { conversation_id: 'outage-1' });
  const second = running(jobs, {
    key: 'owner/hello#27:ai:ready',
    conversation_id: 'outage-2',
    event: event('ai:ready', 27),
  });
  for (const id of ['outage-1', 'outage-2', 'outage-3']) ctx.states[id] = 'error';
  await dispatcher.tick();
  assert.equal(dispatcher.providerBreaker.snapshot('cheap').state, 'open');
  const held = [first, second, third].find((item) => item.infra_retry === undefined);
  assert.ok(held, 'the threshold conversation did not consume an infrastructure retry');
  assert.equal(held.status, 'queued');
  assert.deepEqual(transitions(), [opened]);

  const restored = new JobStore(jobs.file);
  await restored.load();
  const outage = breakersSection(config, restored, ctx.clock).provider_breakers;
  assert.deepEqual(outage.cheap, {
    state: 'open',
    since: new Date(ctx.clock).toISOString(),
    retry_at: new Date(dispatcher.providerBreaker.snapshot('cheap').retry_at).toISOString(),
    trial_until: null,
  });
  assert.equal(outage.free.state, 'closed');
  assert.deepEqual(transitions(), [opened], 'hydration and the status projection emit no transition');
  const api = fakeApi();
  const forge = fakeForgejo({});
  const restarted = createDispatcher(
    config,
    restored,
    (url, request) => (String(url).startsWith('https://forge.example/') ? forge.send(url, request) : api(url, request)),
    quiet,
    () => ctx.clock,
  );
  const before = ctx.calls.filter((call) => call.method === 'POST').length;
  await restarted.tick();
  assert.equal(ctx.calls.filter((call) => call.method === 'POST').length, before);
  const next = queuedJob(restored, 31);
  ctx.clock = restarted.providerBreaker.snapshot('cheap').retry_at + 1;
  await restarted.tick();
  const [trial] = restored.list('running');
  assert.ok(trial?.conversation_id);
  const trialStatus = breakersSection(config, restored, ctx.clock).provider_breakers.cheap;
  assert.equal(trialStatus.state, 'half_open');
  assert.deepEqual(Object.keys(trialStatus).sort(), ['retry_at', 'since', 'state', 'trial_until']);
  assert.ok(trialStatus.trial_until);
  assert.deepEqual(transitions(), [opened, probing]);
  await restarted.tick();
  assert.equal(next.status, 'queued');
  assert.equal(restored.list('running').length, 1);

  await applyControl(restored, 'pause', { repository: 'owner/hello' }, 'operator hold', ctx.clock);
  ctx.states[trial.conversation_id] = 'finished';
  await restarted.tick();
  assert.equal(breakersSection(config, restored, ctx.clock).provider_breakers.cheap.state, 'closed');
  assert.deepEqual(transitions(), [opened, probing, recovered]);
  assert.equal(next.status, 'queued');
  assert.equal(restored.meta.control['repository:owner/hello'].action, 'pause');
  await applyControl(restored, 'resume', { repository: 'owner/hello' }, 'operator release', ctx.clock);
  await restarted.tick();
  assert.ok(restored.list('running').length > 0, 'removing the separate operator hold permits queued work');
  assert.deepEqual(transitions(), [opened, probing, recovered], 'later ticks do not repeat transition metrics');
  assert.deepEqual(
    forge.wrote().filter((request) => /\/labels(?:\/|$)/.test(request)),
    [],
    'provider recovery does not rewrite forge labels',
  );
});

test('an ambiguous trial start keeps its lease and a direct same-owner call cannot start again', async () => {
  const { jobs, dispatcher } = await build({}, { fallback_to: undefined });
  for (const id of ['outage-1', 'outage-2', 'outage-3']) await dispatcher.providerBreaker.reportFailure('cheap', id);
  ctx.clock = dispatcher.providerBreaker.snapshot('cheap').retry_at + 1;
  const job = queuedJob(jobs, 38);
  ctx.failStarts = true;
  await dispatcher.tick();
  const after = ctx.calls.filter((call) => call.method === 'POST').length;
  assert.equal(after, 1);
  assert.ok(dispatcher.providerBreaker.snapshot('cheap').trial_until);
  ctx.failStarts = false;
  assert.equal(await dispatcher.startJob(job, ctx.clock), false);
  assert.equal(ctx.calls.filter((call) => call.method === 'POST').length, after);
});
