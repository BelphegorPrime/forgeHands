// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// escalate_to and fallback_to: escalated rounds and quota fallbacks.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { buildStatus } from '#src/server/status.js';
import { JobStore } from '#src/store/jobs.js';
import {
  build,
  CHANGES,
  ctx,
  ESCALATE,
  env,
  escalating,
  event,
  FREE,
  fakeApi,
  falling,
  issue,
  prEvent,
  quiet,
  rateLimitError,
  runRounds,
  starts,
  WORKER,
  withChanges,
} from './helpers/direct.ts';

test('escalate_to has to name another configured route, on a round route', () => {
  assert.equal(loadConfig(env(escalating())).routes.get('ai:changes').escalateTo, 'ai:escalate');
  assert.equal(loadConfig(env(withChanges())).routes.get('ai:changes').escalateTo, null);
  assert.throws(() => loadConfig(env(escalating({}, { escalate_to: 'ai:nope' }))), /escalate_to/);
  assert.throws(() => loadConfig(env(escalating({}, { escalate_to: 'ai:changes' }))), /escalate_to/);
  assert.equal(
    loadConfig(
      env(
        withChanges({
          LABEL_ROUTES: JSON.stringify({
            'ai:ready': { profile: WORKER, escalate_to: 'ai:escalate' },
            'ai:escalate': { profile: ESCALATE },
          }),
        }),
      ),
    ).routes.get('ai:ready').escalateTo,
    'ai:escalate',
    'an issue route may escalate',
  );
  assert.throws(
    () =>
      loadConfig(
        env(
          withChanges({
            LABEL_ROUTES: JSON.stringify({
              'ai:ready': { profile: WORKER, on: 'main_red', escalate_to: 'ai:escalate' },
              'ai:escalate': { profile: ESCALATE },
            }),
          }),
        ),
      ),
    /round/,
  );
  assert.equal(loadConfig(env(escalating())).escalateFromRound, 3);
  assert.equal(loadConfig(env(escalating({ ESCALATE_FROM_ROUND: '2' }))).escalateFromRound, 2);
  assert.throws(() => loadConfig(env(escalating({ ESCALATE_FROM_ROUND: '4' }))), /ESCALATE_FROM_ROUND/);
});

test('only the last round starts with the profile and tier of the escalation target', async () => {
  const { jobs, dispatcher } = await runRounds({}, 3);
  assert.deepEqual(
    starts().map((c) => c.body.agent_profile_id),
    [CHANGES, CHANGES, ESCALATE],
  );
  assert.equal(starts()[2].body.max_iterations, 90, 'the limits of the own route stay');
  assert.deepEqual(
    jobs.list().map((job) => job.escalated),
    [undefined, undefined, true],
  );
  assert.equal(dispatcher.rounds(prEvent()), 3, 'it counts as a round');
  assert.equal((await dispatcher.enqueue(prEvent())).status, 'rounds_exceeded');
});

test('escalated round records its own attempt with escalation route, profile and tier', async () => {
  const { jobs } = await runRounds({}, 3);
  const attempts = jobs.attempts;
  assert.equal(attempts.length, 3);
  for (const attempt of attempts.slice(0, 2)) {
    assert.equal(attempt.route, 'ai:changes');
    assert.equal(attempt.profile, CHANGES);
    assert.equal(attempt.workflowStage, 'ordinary');
  }
  assert.equal(attempts[2].route, 'ai:escalate');
  assert.equal(attempts[2].profile, ESCALATE);
  assert.equal(attempts[2].tier, 'strong');
  assert.equal(attempts[2].workflowStage, 'escalated');
  assert.equal(attempts[2].workflowKind, 'pull_request');
  assert.equal(attempts[2].workflowKind, attempts[0].workflowKind);
  assert.equal(new Set(attempts.map((attempt) => attempt.conversationId)).size, 3);
});

test('dry run records no attempt', async () => {
  const { jobs, dispatcher } = await build(escalating({ DRY_RUN: '1' }));
  await dispatcher.enqueue(event('ai:ready'));
  await dispatcher.tick();
  assert.equal(jobs.attempts.length, 0);
  assert.equal(starts().length, 0);
});

test('failed create records no attempt', async () => {
  const { jobs, dispatcher } = await build(escalating());
  ctx.failStarts = true;
  await dispatcher.enqueue(event('ai:ready'));
  await dispatcher.tick();
  assert.equal(jobs.attempts.length, 0);
});

test('ESCALATE_FROM_ROUND escalates earlier', async () => {
  await runRounds({ ESCALATE_FROM_ROUND: '2' }, 3);
  assert.deepEqual(
    starts().map((c) => c.body.agent_profile_id),
    [CHANGES, ESCALATE, ESCALATE],
  );
});

test('without escalate_to nothing changes', async () => {
  await runRounds({}, 3, { escalate_to: undefined });
  assert.deepEqual(
    starts().map((c) => c.body.agent_profile_id),
    [CHANGES, CHANGES, CHANGES],
  );
});

test('the escalated round waits for room in the tier of the target', async () => {
  const { jobs, dispatcher } = await build(
    escalating({ MAX_CONCURRENT_PER_TIER: '1', MAX_ROUNDS: '1' }, { escalate_to: 'ai:escalate' }),
  );
  await dispatcher.enqueue(event('ai:escalate', 7)); // an issue worker in the strong tier
  await dispatcher.tick();
  assert.equal(jobs.list()[0].status, 'running');
  await dispatcher.enqueue(prEvent());
  await dispatcher.tick();
  assert.equal(jobs.list()[1].status, 'queued', 'the strong tier is full, although the own tier (free) is not');
  ctx.states[jobs.list()[0].conversation_id] = 'finished';
  await dispatcher.tick();
  await dispatcher.tick();
  assert.equal(jobs.list()[1].status, 'running');
  assert.equal(starts().at(-1).body.agent_profile_id, ESCALATE);
});

test('a round reset by the human resets the escalation', async () => {
  const { jobs, dispatcher } = await runRounds({ HUMAN_LOGIN: 'marcel' }, 3);
  assert.equal((await dispatcher.enqueue(prEvent([], { sender: { login: 'openhands' } }))).status, 'rounds_exceeded');
  assert.equal((await dispatcher.enqueue(prEvent())).status, 'queued');
  await dispatcher.tick();
  assert.equal(starts().at(-1).body.agent_profile_id, CHANGES, 'a fresh budget starts with the own profile');
  assert.equal(jobs.list().at(-1).escalated, undefined);
});

test('/status says that a round was escalated', async () => {
  const { config, jobs, dispatcher } = await build(escalating({ MAX_ROUNDS: '1' }));
  await dispatcher.enqueue(prEvent());
  await dispatcher.tick();
  const status = buildStatus({ config, jobs, now: ctx.clock });
  assert.equal(status.issues[0].runs[0].escalated, 'ai:escalate');
  assert.match(status.issues[0].state, /escalated to ai:escalate/);
});

test('fallback_to has to name another configured route that has no fallback of its own', () => {
  assert.equal(loadConfig(env(falling())).routes.get('ai:ready').fallbackTo, 'ai:ready-free');
  assert.equal(loadConfig(env(falling())).routes.get('ai:escalate').fallbackTo, null);
  assert.throws(() => loadConfig(env(falling({}, { fallback_to: 'ai:nope' }))), /fallback_to/);
  assert.throws(() => loadConfig(env(falling({}, { fallback_to: 'ai:ready' }))), /fallback_to/);
  assert.throws(() => loadConfig(env(falling({}, {}, { fallback_to: 'ai:escalate' }))), /fallback_to/);
});

test('a job whose tier is on hold starts with the profile and tier of the fallback route', async () => {
  const { jobs, dispatcher } = await build(falling());
  dispatcher.scheduler.cooldowns.set('cheap', ctx.clock + 60000);
  await dispatcher.enqueue(event('ai:ready', 1));
  await dispatcher.tick();
  const job = jobs.list()[0];
  assert.equal(job.status, 'running');
  assert.equal(starts()[0].body.agent_profile_id, FREE);
  assert.equal(starts()[0].body.max_iterations, 70, 'the limits of the own route stay');
  assert.equal(job.fell_back, 'ai:ready-free');
  assert.equal(dispatcher.tierOf(job), 'free');
  const status = buildStatus({ config: dispatcher.config, jobs, now: ctx.clock });
  assert.equal(status.issues[0].runs[0].fell_back, 'ai:ready-free');
  assert.match(status.issues[0].state, /fallback to ai:ready-free/);
});

test('without a hold the job starts normally; without fallback_to it waits; with the fallback tier on hold too it waits', async () => {
  let { jobs, dispatcher } = await build(falling());
  await dispatcher.enqueue(event('ai:ready', 1));
  await dispatcher.tick();
  assert.equal(starts().at(-1).body.agent_profile_id, WORKER);
  assert.equal(jobs.list()[0].fell_back, undefined);
  assert.equal(dispatcher.tierOf(jobs.list()[0]), 'cheap');

  ctx.calls = [];
  ({ jobs, dispatcher } = await build(falling({}, { fallback_to: undefined })));
  dispatcher.scheduler.cooldowns.set('cheap', ctx.clock + 60000);
  await dispatcher.enqueue(event('ai:ready', 2));
  await dispatcher.tick();
  assert.equal(jobs.list().at(-1).status, 'queued');
  assert.equal(starts().length, 0);

  ({ jobs, dispatcher } = await build(falling()));
  dispatcher.scheduler.cooldowns.set('cheap', ctx.clock + 60000);
  dispatcher.scheduler.cooldowns.set('free', ctx.clock + 60000);
  await dispatcher.enqueue(event('ai:ready', 3));
  await dispatcher.tick();
  assert.equal(jobs.list().at(-1).status, 'queued');
  assert.equal(starts().length, 0);
});

test('the running fallback job counts in the tier of the fallback route', async () => {
  const { jobs, dispatcher } = await build(falling());
  dispatcher.scheduler.cooldowns.set('cheap', ctx.clock + 60000);
  await dispatcher.enqueue(event('ai:ready', 1));
  await dispatcher.tick();
  assert.equal(jobs.list()[0].fell_back, 'ai:ready-free');
  await dispatcher.enqueue(event('ai:ready', 2));
  await dispatcher.tick();
  assert.equal(jobs.list()[1].status, 'queued', 'the free tier is full (limit 1)');
  assert.equal(starts().length, 1);
});

test('a quota error of a fallback run holds the fallback tier and the job decides afresh', async () => {
  const config = loadConfig(env(falling({ MAX_CONCURRENT_PER_TIER: '2' })));
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const api = fakeApi();
  const send = async (url, request) =>
    new URL(url).pathname.endsWith('/events/search')
      ? { ok: true, status: 200, json: async () => ({ items: [rateLimitError(600)] }) }
      : api(url, request);
  const dispatcher = createDispatcher(config, jobs, send, quiet, () => ctx.clock);
  dispatcher.scheduler.cooldowns.set('cheap', ctx.clock + 60000);
  await dispatcher.enqueue(event('ai:ready', 1));
  await dispatcher.tick();
  const job = jobs.list()[0];
  assert.equal(job.fell_back, 'ai:ready-free');
  ctx.states[job.conversation_id] = 'error';
  await dispatcher.tick();
  assert.equal(job.status, 'queued');
  assert.equal(job.fell_back, undefined);
  assert.ok(dispatcher.scheduler.cooldowns.get('free') > ctx.clock, 'the fallback tier is held');
  assert.equal(dispatcher.scheduler.cooldowns.get('cheap'), ctx.clock + 60000, 'the original tier is not');
  ctx.clock += 61000; // cheap is back, free still on hold
  await dispatcher.tick();
  assert.equal(job.status, 'running');
  assert.equal(job.fell_back, undefined);
  assert.equal(starts().at(-1).body.agent_profile_id, WORKER);
});

test('the run that hits the quota of its own tier starts again at once on the fallback, not after the hold', async () => {
  const config = loadConfig(env(falling({ MAX_CONCURRENT_PER_TIER: '2' })));
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const api = fakeApi();
  const send = async (url, request) =>
    new URL(url).pathname.endsWith('/events/search')
      ? { ok: true, status: 200, json: async () => ({ items: [rateLimitError(18000)] }) }
      : api(url, request);
  const dispatcher = createDispatcher(config, jobs, send, quiet, () => ctx.clock);
  await dispatcher.enqueue(event('ai:ready', 1));
  await dispatcher.tick();
  const job = jobs.list()[0];
  assert.equal(job.fell_back, undefined, 'first run on its own tier');
  ctx.states[job.conversation_id] = 'error';
  await dispatcher.tick();
  assert.ok(
    dispatcher.scheduler.cooldowns.get('cheap') > ctx.clock + 17000000,
    'its tier is held for the five hours the gateway gave',
  );
  assert.equal(job.status, 'running', 'and the same pass started it again');
  assert.equal(job.fell_back, 'ai:ready-free');
  assert.notEqual(starts().at(-1).body.agent_profile_id, WORKER, 'with the fallback profile');
});

test('an escalated round whose escalation tier is on hold and has no fallback waits; with a fallback it falls back from the target', async () => {
  const routes = (target = {}) => ({
    MAX_ROUNDS: '1',
    LABEL_ROUTES: JSON.stringify({
      'ai:ready': { profile: WORKER, tier: 'free' },
      'ai:changes': {
        profile: CHANGES,
        tier: 'free',
        max_iterations: 90,
        on: 'pull_request',
        escalate_to: 'ai:escalate',
      },
      'ai:escalate': { profile: ESCALATE, tier: 'strong', ...target },
      'ai:escalate-free': { profile: FREE, tier: 'cheap' },
    }),
  });
  let { jobs, dispatcher } = await build(routes());
  dispatcher.scheduler.cooldowns.set('strong', ctx.clock + 60000);
  await dispatcher.enqueue(prEvent());
  await dispatcher.tick();
  assert.equal(jobs.list()[0].status, 'queued');
  assert.equal(starts().length, 0, 'the own tier (free) is not on hold, but the escalation target is');

  ({ jobs, dispatcher } = await build(routes({ fallback_to: 'ai:escalate-free' })));
  dispatcher.scheduler.cooldowns.set('strong', ctx.clock + 60000);
  await dispatcher.enqueue(prEvent());
  await dispatcher.tick();
  assert.equal(jobs.list()[0].status, 'running');
  assert.equal(jobs.list()[0].escalated, true);
  assert.equal(jobs.list()[0].fell_back, 'ai:escalate-free');
  assert.equal(starts()[0].body.agent_profile_id, FREE);
});

test('resuming a stuck conversation leaves its one attempt open until it finishes', async () => {
  const { jobs, dispatcher } = await build({ RESUME_ATTEMPTS: '1' });
  await dispatcher.enqueue(event('ai:ready'));
  await dispatcher.tick();
  const job = jobs.list()[0];
  const id = job.conversation_id;
  ctx.states[id] = 'stuck';
  ctx.costs[id] = 0.25;
  await dispatcher.tick();
  assert.equal(job.resumes, 1);
  assert.equal(job.conversation_id, id);
  assert.equal(jobs.attempts.length, 1);
  assert.equal(jobs.attempts[0].finishedAt, null);
  assert.equal(jobs.attempts[0].terminalReason, null);

  ctx.clock += 61000;
  ctx.states[id] = 'finished';
  ctx.costs[id] = 0.5;
  await dispatcher.tick();
  assert.equal(jobs.attempts.length, 1);
  assert.equal(jobs.attempts[0].conversationId, id);
  assert.equal(jobs.attempts[0].finishedAt, ctx.clock);
  assert.equal(jobs.attempts[0].terminalReason, 'finished');
  assert.equal(jobs.attempts[0].costAmount, 0.5);
});

for (const [state, reason] of [
  ['paused', 'paused'],
  ['error', 'max_iterations'],
  ['error', 'error'],
] as const) {
  test(`a run with no continuation closes its attempt as ${reason}`, async () => {
    const { dispatcher, jobs } = await build({ PAUSE_RESUMES: '0', RESUME_ATTEMPTS: '0', ERROR_RETRIES: '0' });
    await dispatcher.enqueue(event('ai:ready'));
    await dispatcher.tick();
    const id = jobs.list()[0].conversation_id;
    if (reason === 'max_iterations') {
      const api = dispatcher.api.bind(dispatcher);
      dispatcher.api = (method, path, ...args) =>
        method === 'GET' && path.startsWith(`/api/conversations/${id}/events/search?`)
          ? Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({ items: [{ kind: 'ConversationErrorEvent', code: 'MaxIterationsReached' }] }),
            })
          : api(method, path, ...args);
    }
    ctx.clock += 1000;
    ctx.states[id] = state;
    ctx.costs[id] = 0.75;
    await dispatcher.tick();
    assert.equal(jobs.list()[0].status, 'failed');
    assert.equal(jobs.attempts.length, 1);
    const [attempt] = jobs.attempts;
    assert.equal(attempt.conversationId, id);
    assert.equal(attempt.finishedAt, ctx.clock);
    assert.equal(attempt.terminalReason, reason);
    assert.equal(attempt.costAmount, 0.75);
  });
}

test('a timeout continuation keeps one attempt open until the timeout budget is exhausted', async () => {
  const { config, dispatcher, jobs } = await build({ MAX_RUN_MINUTES: '1', RESUME_ATTEMPTS: '1' });
  await dispatcher.enqueue(event('ai:ready'));
  await dispatcher.tick();
  const job = jobs.list()[0];
  const id = job.conversation_id;
  dispatcher.forge.getIssue = async () => issue(1, 'open', { labels: [{ name: 'ai:ready' }] });

  ctx.clock += config.maxRunMs + 1;
  ctx.costs[id] = 0.25;
  await dispatcher.tick();
  assert.equal(job.resumes, 1);
  assert.equal(job.conversation_id, id);
  assert.equal(jobs.attempts.length, 1);
  assert.equal(jobs.attempts[0].conversationId, id);
  assert.equal(jobs.attempts[0].finishedAt, null);
  assert.equal(jobs.attempts[0].terminalReason, null);

  ctx.clock += config.maxRunMs + 1;
  ctx.costs[id] = 0.75;
  await dispatcher.tick();
  assert.equal(job.status, 'failed');
  assert.equal(jobs.attempts.length, 1);
  const [attempt] = jobs.attempts;
  assert.equal(attempt.conversationId, id);
  assert.equal(attempt.finishedAt, ctx.clock);
  assert.equal(attempt.terminalReason, 'timeout');
  assert.equal(attempt.costAmount, 0.75);
});

test('a failed round closes its own attempt before the escalation opens another', async () => {
  const { jobs, dispatcher } = await build(escalating({ RESUME_ATTEMPTS: '0' }));
  const pr = prEvent();
  dispatcher.forge.getPull = async () => ({
    ...pr.pull_request,
    state: 'open',
    base: { ref: 'main' },
    head: { ...pr.pull_request.head, sha: 'a'.repeat(40) },
  });
  await dispatcher.enqueue(pr);
  await dispatcher.tick();
  const id = jobs.list()[0].conversation_id;
  ctx.states[id] = 'stuck';
  await dispatcher.tick();
  await dispatcher.tick();
  const [first, second] = jobs.attempts;
  assert.equal(jobs.attempts.length, 2);
  assert.equal(first.conversationId, id);
  assert.equal(first.finishedAt, ctx.clock);
  assert.equal(first.terminalReason, 'stuck');
  assert.notEqual(second.conversationId, id);
  assert.equal(second.route, 'ai:escalate');
  assert.equal(second.finishedAt, null);
});

test('an OpenHands 404 closes the deleted attempt without usage', async () => {
  const { jobs, dispatcher } = await build({});
  await dispatcher.enqueue(event('ai:ready'));
  await dispatcher.tick();
  const id = jobs.list()[0].conversation_id;
  const api = dispatcher.api.bind(dispatcher);
  dispatcher.api = (method, path, ...args) =>
    method === 'GET' && path === '/api/conversations/' + id
      ? Promise.resolve({ ok: false, status: 404 })
      : api(method, path, ...args);
  await dispatcher.tick();
  assert.equal(jobs.attempts.length, 1);
  assert.equal(jobs.attempts[0].conversationId, id);
  assert.equal(jobs.attempts[0].finishedAt, ctx.clock);
  assert.equal(jobs.attempts[0].terminalReason, 'deleted');
  assert.equal(jobs.attempts[0].tokens, null);
  assert.equal(jobs.attempts[0].costAmount, null);
});

for (const [initial, terminal] of [
  ['stuck', 'timeout'],
  ['paused', 'paused'],
]) {
  test(`a pending continuation from ${initial} is finalized once as ${terminal} after a restart`, async (context) => {
    ctx.clock = Date.parse('2026-12-11T13:00:00Z');
    context.mock.timers.enable({ apis: ['Date'], now: ctx.clock });
    const { config, jobs, dispatcher } = await build({
      MAX_RUN_MINUTES: '1',
      RESUME_ATTEMPTS: '1',
      PAUSE_RESUMES: '1',
    });
    await dispatcher.enqueue(event('ai:ready'));
    await dispatcher.tick();
    const job = jobs.list()[0];
    const id = job.conversation_id;
    const runPath = '/api/conversations/' + id + '/run';
    const api = dispatcher.api.bind(dispatcher);
    dispatcher.api = (method, path, ...args) =>
      method === 'POST' && path === runPath
        ? Promise.resolve(new Response(null, { status: 503 }))
        : api(method, path, ...args);
    dispatcher.forge.getIssue = async () => issue(1, 'open', { labels: [{ name: 'ai:ready' }] });
    ctx.states[id] = initial;
    await dispatcher.tick();
    assert.equal(job.resume_pending, true);

    const before = jobs.listAttempts(ctx.clock);
    assert.equal(before.length, 1);
    assert.equal(before[0].conversationId, id);
    assert.equal(before[0].finishedAt, null);
    assert.equal(before[0].terminalReason, null);
    await jobs.persist(ctx.clock);
    const reloaded = new JobStore(jobs.file);
    await reloaded.load();
    assert.deepEqual(reloaded.listAttempts(ctx.clock), before);

    const transport = fakeApi();
    let runCalls = 0;
    const restarted = createDispatcher(
      config,
      reloaded,
      async (url, request) => {
        if (request.method === 'POST' && new URL(url).pathname === runPath) {
          runCalls++;
          return new Response(null, { status: 503 });
        }
        return transport(url, request);
      },
      quiet,
      () => ctx.clock,
    );
    ctx.clock = job.resumed_at + config.maxRunMs;
    await restarted.tick();
    assert.equal(runCalls, 1, 'the continuation is still retried at the deadline');
    assert.deepEqual(reloaded.listAttempts(ctx.clock), before);

    ctx.clock++;
    await restarted.tick();
    assert.equal(runCalls, 1, 'no continuation was attempted after the deadline');
    assert.equal(reloaded.list()[0].status, 'failed');
    const after = [{ ...before[0], finishedAt: ctx.clock, terminalReason: terminal }];
    assert.deepEqual(reloaded.listAttempts(ctx.clock), after);

    await restarted.tick();
    await reloaded.persist(ctx.clock);
    const finalStore = new JobStore(jobs.file);
    await finalStore.load();
    assert.deepEqual(finalStore.listAttempts(ctx.clock), after);
  });
}
