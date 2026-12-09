// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// Control scheduling: a durable control hold keeps the matching jobs queued while unrelated work starts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { ctx, quiet, env, fakeApi, event, starts } from './helpers/direct.ts';
import { applyControl } from '../src/agent/control.ts';
import { JobStore } from '../src/store/jobs.ts';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { loadConfig } from '../src/config.ts';

async function setup() {
  const config = loadConfig(env({ ALLOWED_REPOS: 'owner/hello,owner/other', MAX_CONCURRENT: '5', MAX_RUNS_PER_HOUR: '1000' }));
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const dispatcher = new Dispatcher(config, jobs, fakeApi(), quiet, () => ctx.clock);
  return { config, jobs, dispatcher };
}

function seed(jobs, label, number, repository = 'owner/hello', created = ctx.clock) {
  const e = event(label, number, { repository: { full_name: repository, clone_url: 'https://forge.example/' + repository + '.git', default_branch: 'main' } });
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
