// @ts-nocheck -- replay fixtures share the deliberately loose direct test helpers.
// A provider failure on a tier whose route has fallback_to holds that tier and restarts the job on the fallback route at once.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { JobStore } from '../src/store/jobs.ts';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { loadConfig } from '../src/config.ts';
import { PROVIDER_FALLBACK_HOLD_MS, PROVIDER_FALLBACK_LIMIT } from '../src/agent/run-watcher.ts';
import { ctx, env, event, fakeApi, fakeForgejo, falling, quiet, FREE, WORKER } from './helpers/direct.ts';

const unavailable = [{ kind: 'ConversationErrorEvent', code: 'LLMServiceUnavailableError', detail: 'Maximum combo retry limit reached' }];

async function build(extra = {}, route = {}, free = {}) {
  const config = loadConfig(env(falling(extra, route, free)));
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const api = fakeApi();
  const forgejo = fakeForgejo({});
  const send = async (url, request) => {
    const u = new URL(url);
    if (String(url).startsWith('https://forge.example/')) return forgejo.send(url, request);
    if (u.pathname.endsWith('/events/search')) return { ok: true, status: 200, json: async () => ({ items: unavailable }) };
    return api(url, request);
  };
  return { config, jobs, dispatcher: new Dispatcher(config, jobs, send, quiet, () => ctx.clock) };
}
const running = (jobs, extra = {}) => jobs.add({ key: 'owner/hello#26:ai:ready', label: 'ai:ready', status: 'running', created: ctx.clock, started: ctx.clock,
  conversation_id: 'conv-1', event: event('ai:ready', 26), ...extra });
const profileOf = (call) => JSON.stringify(call.body ?? '').match(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}/g) ?? [];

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
