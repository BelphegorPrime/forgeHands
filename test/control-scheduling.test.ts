// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// Control scheduling: a durable control hold keeps the matching jobs queued while unrelated work starts.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyControl } from '#src/agent/control.js';
import { loadConfig } from '#src/config.js';
import { gaugeSamples } from '#src/metrics.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { buildStatus } from '#src/server/status.js';
import { JobStore } from '#src/store/jobs.js';
import { ctx, ESCALATE, env, event, fakeApi, starts, WORKER } from './helpers/direct.ts';

let logs = [];

async function setup(extra = {}) {
  const config = loadConfig(
    env({
      ALLOWED_REPOS: 'owner/hello,owner/other',
      MAX_CONCURRENT: '5',
      MAX_RUNS_PER_HOUR: '1000',
      STALL_ALERT_MINUTES: '1',
      ...extra,
    }),
  );
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const logger = {
    error(...args) {
      logs.push(args.join(' '));
    },
    log(...args) {
      logs.push(args.join(' '));
    },
  };
  const dispatcher = createDispatcher(config, jobs, fakeApi(), logger, () => ctx.clock);
  return { config, jobs, dispatcher, logger };
}
const idleLines = () => logs.filter((line) => line.startsWith('idle: '));
const stallLines = () => logs.filter((line) => line.startsWith('stall alert'));
const expiryLines = () => logs.filter((line) => line.startsWith('Control limits expired'));

function seed(jobs, label, number, repository = 'owner/hello', created = ctx.clock) {
  const e = event(label, number, {
    repository: {
      full_name: repository,
      clone_url: 'https://forge.example/' + repository + '.git',
      default_branch: 'main',
    },
  });
  return jobs.add({ key: repository + '#' + number + ':' + label, label, event: e, status: 'queued', created });
}

test('a repository pause keeps the older matching job queued while a newer job of another repository starts', async () => {
  const { jobs, dispatcher } = await setup();
  const held = seed(jobs, 'ai:ready', 1, 'owner/hello', ctx.clock);
  const other = seed(jobs, 'ai:ready', 2, 'owner/other', ctx.clock + 1);
  await applyControl(jobs, 'pause', { repository: 'owner/hello' }, 'test', ctx.clock);
  assert.equal(dispatcher.scheduler.pickNext(ctx.clock, new Set()), other);
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  assert.equal(held.status, 'queued');
  assert.equal(other.status, 'running');
});

test('repository match is on the lower-cased full name', async () => {
  const { jobs, dispatcher } = await setup();
  const held = seed(jobs, 'ai:ready', 1, 'owner/hello', ctx.clock);
  await applyControl(jobs, 'pause', { repository: 'Owner/Hello' }, 'test', ctx.clock);
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.equal(held.status, 'queued');
});

test('a route hold matches the exact job label only', async () => {
  const { jobs, dispatcher } = await setup();
  const ready = seed(jobs, 'ai:ready', 1, 'owner/hello', ctx.clock);
  const escalate = seed(jobs, 'ai:escalate', 2, 'owner/hello', ctx.clock + 1);
  await applyControl(jobs, 'pause', { route: 'ai:ready' }, 'test', ctx.clock);
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  assert.equal(ready.status, 'queued');
  assert.equal(escalate.status, 'running');
});

test('a global drain holds every queued job', async () => {
  const { jobs, dispatcher } = await setup();
  await applyControl(jobs, 'drain', {}, 'test', ctx.clock);
  const one = seed(jobs, 'ai:ready', 1, 'owner/hello', ctx.clock);
  const two = seed(jobs, 'ai:ready', 2, 'owner/other', ctx.clock + 1);
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.equal(one.status, 'queued');
  assert.equal(two.status, 'queued');
});

test('holdOf reports control for a held job and null for an unrelated one', async () => {
  const { jobs, dispatcher } = await setup();
  const held = seed(jobs, 'ai:ready', 1, 'owner/hello', ctx.clock);
  const other = seed(jobs, 'ai:ready', 2, 'owner/other', ctx.clock + 1);
  await applyControl(jobs, 'pause', { repository: 'owner/hello' }, 'test', ctx.clock);
  assert.deepEqual(dispatcher.scheduler.holdOf(held, ctx.clock), { reason: 'control' });
  assert.equal(dispatcher.scheduler.holdOf(other, ctx.clock), null);
});

test('the control reason comes before a quota cooldown', async () => {
  const { jobs, dispatcher } = await setup();
  const job = seed(jobs, 'ai:ready', 1, 'owner/hello', ctx.clock);
  await applyControl(jobs, 'pause', { repository: 'owner/hello' }, 'test', ctx.clock);
  dispatcher.scheduler.cooldowns.set('free', ctx.clock + 3_600_000);
  assert.deepEqual(dispatcher.scheduler.holdOf(job, ctx.clock), { reason: 'control' });
  await applyControl(jobs, 'resume', { repository: 'owner/hello' }, 'test', ctx.clock + 1);
  assert.deepEqual(dispatcher.scheduler.holdOf(job, ctx.clock + 1), { reason: 'quota', tier: 'free' });
});

test('a direct startJob on a held job returns false and changes nothing', async () => {
  const { jobs, dispatcher } = await setup();
  const job = seed(jobs, 'ai:ready', 1, 'owner/hello', ctx.clock);
  await applyControl(jobs, 'pause', { repository: 'owner/hello' }, 'test', ctx.clock);
  const beforeJob = JSON.stringify(job);
  const beforeMeta = JSON.stringify(jobs.meta);
  const result = await dispatcher.startJob(job, ctx.clock);
  assert.equal(result, false);
  assert.equal(starts().length, 0);
  assert.equal(ctx.calls.length, 0);
  assert.equal(job.attempts, 0);
  assert.equal(job.status, 'queued');
  assert.equal(job.label, 'ai:ready');
  assert.equal(job.next_try, undefined);
  assert.equal(jobs.meta.clone_breaker?.trial, undefined);
  assert.equal(JSON.stringify(job), beforeJob);
  assert.equal(JSON.stringify(jobs.meta), beforeMeta);
});

test('after resume the held job starts on the next tick', async () => {
  const { jobs, dispatcher } = await setup();
  const job = seed(jobs, 'ai:ready', 1, 'owner/hello', ctx.clock);
  await applyControl(jobs, 'pause', { repository: 'owner/hello' }, 'test', ctx.clock);
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.equal(job.status, 'queued');
  await applyControl(jobs, 'resume', { repository: 'owner/hello' }, 'test', ctx.clock + 1);
  ctx.clock += 1;
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  assert.equal(job.status, 'running');
});

test('two queued jobs held by a repository pause are reported as control in idle state, log line and status, and nothing starts', async () => {
  logs = [];
  const { config, jobs, dispatcher } = await setup();
  const one = seed(jobs, 'ai:ready', 1, 'owner/hello', ctx.clock);
  const two = seed(jobs, 'ai:ready', 2, 'owner/hello', ctx.clock + 1);
  const before = [one, two].map((job) => [job.attempts, job.next_try]);
  await applyControl(jobs, 'pause', { repository: 'owner/hello' }, 'test', ctx.clock);
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.equal(one.status, 'queued');
  assert.equal(two.status, 'queued');
  assert.deepEqual(
    [one, two].map((job) => [job.attempts, job.next_try]),
    before,
  );
  const idle = dispatcher.idleReporter.idleState();
  assert.deepEqual(idle.reasons, {
    dependencies: 0,
    files: 0,
    quota: 0,
    disk: 0,
    hourly: 0,
    concurrency: 0,
    clone_breaker: 0,
    control: 2,
    could_start: 0,
    cycle: 0,
    stuck: 0,
  });
  const last = idleLines().at(-1);
  assert.ok(last, 'idle line logged');
  assert.ok(last.endsWith(', 2 held (control)'), last);
  const status = buildStatus({ config, jobs, now: ctx.clock, idle: dispatcher.idleReporter.idleState() });
  assert.equal(status.idle.reasons.control, 2);
  assert.deepEqual(status.idle.reasons, idle.reasons);
});

test('the idle gauge carries the control reason for held jobs', async () => {
  logs = [];
  const { config, jobs, dispatcher } = await setup();
  seed(jobs, 'ai:ready', 1, 'owner/hello', ctx.clock);
  seed(jobs, 'ai:ready', 2, 'owner/hello', ctx.clock + 1);
  await applyControl(jobs, 'pause', { repository: 'owner/hello' }, 'test', ctx.clock);
  await dispatcher.tick();
  const samples = gaugeSamples(
    config,
    jobs,
    dispatcher.scheduler.cooldowns,
    ctx.clock,
    null,
    dispatcher.idleReporter.idleState(),
  ).filter((s) => s.name === 'forgehands_idle_jobs' && s.labels.reason === 'control');
  assert.equal(samples.length, 1);
  assert.equal(samples[0].value, 2);
});

test('mixed case: tick starts only the unheld job, then idle reports the held one as control', async () => {
  logs = [];
  const { jobs, dispatcher } = await setup();
  const held = seed(jobs, 'ai:ready', 1, 'owner/hello', ctx.clock);
  const other = seed(jobs, 'ai:ready', 2, 'owner/other', ctx.clock + 1);
  await applyControl(jobs, 'pause', { repository: 'owner/hello' }, 'test', ctx.clock);
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  assert.equal(other.status, 'running');
  assert.equal(held.status, 'queued');
  assert.equal(dispatcher.idleReporter.idleState(), null);
  ctx.states[other.conversation_id] = 'finished';
  ctx.clock += 60000;
  await dispatcher.tick();
  assert.equal(dispatcher.idleReporter.idleState().reasons.control, 1);
  assert.equal(held.status, 'queued');
});

test('no stall alert with only control-held jobs, however long they wait', async () => {
  logs = [];
  const { jobs, dispatcher } = await setup();
  seed(jobs, 'ai:ready', 1, 'owner/hello', ctx.clock);
  await applyControl(jobs, 'pause', { repository: 'owner/hello' }, 'test', ctx.clock);
  await dispatcher.tick();
  ctx.clock += 10 * 60000;
  await dispatcher.tick();
  await dispatcher.tick();
  ctx.clock += 60000;
  await dispatcher.tick();
  assert.equal(stallLines().length, 0, stallLines().join('\n'));
  assert.equal(dispatcher.idleReporter.idleState().reasons.control, 1);
});

test('resume clears the control hold in idle reporting and the next tick starts the job', async () => {
  logs = [];
  const { jobs, dispatcher } = await setup();
  const job = seed(jobs, 'ai:ready', 1, 'owner/hello', ctx.clock);
  await applyControl(jobs, 'pause', { repository: 'owner/hello' }, 'test', ctx.clock);
  await dispatcher.tick();
  assert.equal(dispatcher.idleReporter.idleState().reasons.control, 1);
  await applyControl(jobs, 'resume', { repository: 'owner/hello' }, 'test', ctx.clock + 1);
  ctx.clock += 1;
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  assert.equal(job.status, 'running');
  assert.equal(dispatcher.idleReporter.idleState(), null);
});

test('temporary global, tier and hourly controls govern actual starts and expiry restores capacity', async () => {
  const { config, jobs, dispatcher } = await setup();
  const first = seed(jobs, 'ai:ready', 31);
  const next = seed(jobs, 'ai:ready', 32);
  const other = seed(jobs, 'ai:escalate', 33);
  await dispatcher.changeRuntimeLimits(
    {
      values: { max_concurrent: 1, max_runs_per_hour: 1, max_concurrent_per_tier: { free: 1 } },
      minutes: 1,
    },
    'short deployment hold',
  );
  await dispatcher.tick();
  assert.equal(first.status, 'running');
  assert.equal(starts().length, 1);
  assert.deepEqual(dispatcher.scheduler.holdOf(next, ctx.clock), { reason: 'concurrency', scope: 'global' });

  await dispatcher.changeRuntimeLimits(
    {
      values: { max_concurrent: 5, max_runs_per_hour: 1, max_concurrent_per_tier: { free: 1 } },
      minutes: 1,
    },
    'check tier hold',
  );
  await dispatcher.tick();
  assert.deepEqual(dispatcher.scheduler.holdOf(next, ctx.clock), {
    reason: 'concurrency',
    tier: 'free',
    scope: 'tier',
  });
  assert.deepEqual(dispatcher.scheduler.holdOf(other, ctx.clock), { reason: 'hourly' });
  assert.equal(starts().length, 1);

  ctx.clock += 60000;
  await dispatcher.tick();
  assert.equal(starts().length, 3);
  assert.equal(jobs.meta.control_limits?.action, 'expire');
  assert.equal(buildStatus({ config, jobs, now: ctx.clock }).limits.max_runs_per_hour, 1000);
});

test('changeLimits applies global, per-tier and hourly caps and a replacement returns omitted fields to configured values', async () => {
  logs = [];
  const { jobs, dispatcher } = await setup();
  const first = seed(jobs, 'ai:ready', 41);
  const next = seed(jobs, 'ai:ready', 42);
  const other = seed(jobs, 'ai:escalate', 43);
  await dispatcher.changeLimits({ max_concurrent: 1 }, 60, 'global hold');
  await dispatcher.tick();
  assert.equal(first.status, 'running');
  assert.equal(starts().length, 1);
  assert.deepEqual(dispatcher.scheduler.holdOf(next, ctx.clock), { reason: 'concurrency', scope: 'global' });
  assert.deepEqual(dispatcher.scheduler.holdOf(other, ctx.clock), { reason: 'concurrency', scope: 'global' });

  // The replacement drops the global cap and adds only the free tier: an unnamed tier keeps its configured limit.
  await dispatcher.changeLimits({ max_concurrent: 5, max_concurrent_per_tier: { free: 1 } }, 60, 'tier hold');
  await dispatcher.tick();
  assert.deepEqual(dispatcher.scheduler.holdOf(next, ctx.clock), {
    reason: 'concurrency',
    tier: 'free',
    scope: 'tier',
  });
  assert.equal(other.status, 'running');
  assert.equal(starts().length, 2);

  await dispatcher.changeLimits({ max_runs_per_hour: 2 }, 60, 'hourly hold');
  await dispatcher.tick();
  assert.equal(starts().length, 2);
  assert.deepEqual(dispatcher.scheduler.holdOf(next, ctx.clock), { reason: 'hourly' });
});

test('an explicit route cap bounds a named tier override and an unnamed tier keeps its configured limit', async () => {
  const { jobs, dispatcher } = await setup({
    LABEL_ROUTES: JSON.stringify({
      'ai:ready': { profile: WORKER, tier: 'free', max_concurrent: 1 },
      'ai:escalate': { profile: ESCALATE, tier: 'strong' },
    }),
  });
  const freeOne = seed(jobs, 'ai:ready', 51);
  const freeTwo = seed(jobs, 'ai:ready', 52);
  await dispatcher.changeLimits({ max_concurrent: 5, max_concurrent_per_tier: { free: 3 } }, 60, 'named tier');
  await dispatcher.tick();
  assert.equal(freeOne.status, 'running');
  assert.deepEqual(dispatcher.scheduler.holdOf(freeTwo, ctx.clock), {
    reason: 'concurrency',
    tier: 'free',
    scope: 'tier',
  });

  // strong is not named by the override, so the configured per-tier limit of 2 applies.
  const strongOne = seed(jobs, 'ai:escalate', 53);
  const strongTwo = seed(jobs, 'ai:escalate', 54);
  await dispatcher.tick();
  assert.equal(strongOne.status, 'running');
  assert.equal(strongTwo.status, 'running');
  assert.equal(starts().length, 3);
  assert.equal(freeTwo.status, 'queued');
});

test('expiry applies exactly at the boundary, logs once and is not replayed after restart', async () => {
  logs = [];
  const { config, jobs, dispatcher, logger } = await setup();
  const first = seed(jobs, 'ai:ready', 61, 'owner/hello', ctx.clock);
  await dispatcher.changeLimits({ max_runs_per_hour: 1 }, 1, 'one minute hold');
  await dispatcher.tick();
  assert.equal(first.status, 'running');
  const expiresAt = ctx.clock + 60000;
  assert.equal(jobs.meta.limit_override?.expiresAt, expiresAt);
  const later = seed(jobs, 'ai:escalate', 62, 'owner/hello', ctx.clock + 1);

  ctx.clock = expiresAt - 1;
  await dispatcher.tick();
  assert.equal(later.status, 'queued');
  assert.deepEqual(dispatcher.scheduler.holdOf(later, ctx.clock), { reason: 'hourly' });
  assert.equal(expiryLines().length, 0);
  assert.equal(jobs.meta.limit_override?.action, 'set');

  ctx.clock = expiresAt;
  await dispatcher.tick();
  assert.equal(later.status, 'running');
  assert.equal(jobs.meta.limit_override?.action, 'expire');
  assert.equal(jobs.meta.limit_override?.reason, 'one minute hold');
  assert.equal(expiryLines().length, 1);

  await dispatcher.tick();
  await dispatcher.tick();
  assert.equal(expiryLines().length, 1);

  const reloaded = new JobStore(join(ctx.dir, 'jobs.json'));
  await reloaded.load();
  assert.equal(reloaded.meta.limit_override?.action, 'expire');
  const restarted = createDispatcher(config, reloaded, fakeApi(), logger, () => ctx.clock);
  await restarted.tick();
  assert.equal(expiryLines().length, 1);
});

test('lowering a limit leaves running conversations alone and clearing reopens capacity', async () => {
  const { jobs, dispatcher } = await setup({ MAX_CONCURRENT_PER_TIER: '3' });
  const one = seed(jobs, 'ai:ready', 71);
  const two = seed(jobs, 'ai:ready', 72);
  await dispatcher.tick();
  assert.equal(one.status, 'running');
  assert.equal(two.status, 'running');
  const conversations = [one.conversation_id, two.conversation_id];
  const startsBefore = starts().length;

  await dispatcher.changeLimits({ max_concurrent: 1 }, 60, 'lower for deploy');
  const three = seed(jobs, 'ai:ready', 73);
  await dispatcher.tick();
  assert.equal(one.status, 'running');
  assert.equal(two.status, 'running');
  assert.deepEqual([one.conversation_id, two.conversation_id], conversations);
  assert.equal(starts().length, startsBefore);
  assert.equal(three.status, 'queued');
  assert.deepEqual(dispatcher.scheduler.holdOf(three, ctx.clock), { reason: 'concurrency', scope: 'global' });

  await dispatcher.changeLimits(null, 1, 'deploy done');
  assert.equal(jobs.meta.limit_override?.action, 'clear');
  await dispatcher.tick();
  assert.equal(three.status, 'running');
  assert.equal(starts().length, startsBefore + 1);
  assert.deepEqual([one.conversation_id, two.conversation_id], conversations);
});
