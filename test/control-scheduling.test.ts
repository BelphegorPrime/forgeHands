// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// Control scheduling: a durable control hold keeps the matching jobs queued while unrelated work starts.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyControl } from '../src/agent/control.ts';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { loadConfig } from '../src/config.ts';
import { gaugeSamples } from '../src/metrics.ts';
import { buildStatus } from '../src/server/status.ts';
import { JobStore } from '../src/store/jobs.ts';
import { ctx, env, event, fakeApi, quiet, starts } from './helpers/direct.ts';

let logs = [];

async function setup() {
  const config = loadConfig(
    env({
      ALLOWED_REPOS: 'owner/hello,owner/other',
      MAX_CONCURRENT: '5',
      MAX_RUNS_PER_HOUR: '1000',
      STALL_ALERT_MINUTES: '1',
    }),
  );
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const logger = {
    error(...args) {
      logs.push(args.join(' '));
    },
  };
  const dispatcher = new Dispatcher(config, jobs, fakeApi(), logger, () => ctx.clock);
  return { config, jobs, dispatcher, logger };
}
const idleLines = () => logs.filter((line) => line.startsWith('idle: '));
const stallLines = () => logs.filter((line) => line.startsWith('stall alert'));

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
  assert.deepEqual(dispatcher.holdOf(held, ctx.clock), { reason: 'control' });
  assert.equal(dispatcher.holdOf(other, ctx.clock), null);
});

test('the control reason comes before a quota cooldown', async () => {
  const { jobs, dispatcher } = await setup();
  const job = seed(jobs, 'ai:ready', 1, 'owner/hello', ctx.clock);
  await applyControl(jobs, 'pause', { repository: 'owner/hello' }, 'test', ctx.clock);
  dispatcher.cooldowns.set('free', ctx.clock + 3_600_000);
  assert.deepEqual(dispatcher.holdOf(job, ctx.clock), { reason: 'control' });
  await applyControl(jobs, 'resume', { repository: 'owner/hello' }, 'test', ctx.clock + 1);
  assert.deepEqual(dispatcher.holdOf(job, ctx.clock + 1), { reason: 'quota', tier: 'free' });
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
  const idle = dispatcher.idleState();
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
  const status = buildStatus(config, jobs, ctx.clock, undefined, [], null, { idle: dispatcher.idleState() });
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
  const samples = gaugeSamples(config, jobs, dispatcher.cooldowns, ctx.clock, null, dispatcher.idleState()).filter(
    (s) => s.name === 'forgehands_idle_jobs' && s.labels.reason === 'control',
  );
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
  assert.equal(dispatcher.idleState(), null);
  ctx.states[other.conversation_id] = 'finished';
  ctx.clock += 60000;
  await dispatcher.tick();
  assert.equal(dispatcher.idleState().reasons.control, 1);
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
  assert.equal(dispatcher.idleState().reasons.control, 1);
});

test('resume clears the control hold in idle reporting and the next tick starts the job', async () => {
  logs = [];
  const { jobs, dispatcher } = await setup();
  const job = seed(jobs, 'ai:ready', 1, 'owner/hello', ctx.clock);
  await applyControl(jobs, 'pause', { repository: 'owner/hello' }, 'test', ctx.clock);
  await dispatcher.tick();
  assert.equal(dispatcher.idleState().reasons.control, 1);
  await applyControl(jobs, 'resume', { repository: 'owner/hello' }, 'test', ctx.clock + 1);
  ctx.clock += 1;
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  assert.equal(job.status, 'running');
  assert.equal(dispatcher.idleState(), null);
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
  assert.equal(buildStatus(config, jobs, ctx.clock).limits.max_runs_per_hour, 1000);
});
