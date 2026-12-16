// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The correlation and policy-digest helpers that let audit events be linked and compared without storing any text.
import { createDispatcher } from '#src/runtime/dispatcher.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  auditPolicyDigest,
  prAuditCorrelation,
  safeAudit,
  ticketAuditCorrelation,
} from '#src/agent/audit-context.js';
import { applyControl } from '#src/agent/control.js';
import { loadConfig } from '#src/config.js';
import { JobStore } from '#src/store/jobs.js';
import { build, ctx, env, event, quiet } from './helpers/direct.ts';

const dispatchEvents = (jobs) =>
  jobs.auditSnapshot().events.filter((entry) => entry.type === 'dispatch' && entry.source === 'openhands');

// A forge that answers reads and an OpenHands that loses the connection (no HTTP answer) for the conversation start.
function lostConnectionSend() {
  return async (url, request) => {
    const reply = (value) => ({ ok: true, status: 200, json: async () => value });
    if (String(url).startsWith('https://forge.example/')) {
      const path = new URL(url).pathname;
      if (request.method === 'GET' && /\/pulls\/\d+$/.test(path))
        return reply({ number: 34, state: 'open', title: 'Fix', head: { ref: 'ai/issue-1', sha: 'cafe' } });
      if (request.method === 'GET' && /\/issues\/\d+$/.test(path))
        return reply({ number: 9, state: 'open', labels: [{ name: 'ai:ready' }] });
      return reply(request.method === 'GET' ? [] : { id: 77 });
    }
    if (request.method === 'POST' && new URL(url).pathname === '/api/conversations') throw new Error('socket hang up');
    return reply({});
  };
}

function auditInput(overrides = {}) {
  return {
    sourceKey: { producer: 'forgejo', repository: 'owner/hello', issue: 7 },
    correlationId: 'owner/hello#7',
    repository: 'owner/hello',
    issue: 7,
    actor: 'agent',
    source: 'forgejo',
    type: 'dispatch',
    outcome: 'observed',
    reasonCode: 'observed',
    occurredAt: Date.UTC(2026, 0, 2),
    ...overrides,
  };
}

test('ticket correlation is lower-case and ends with #<issue>', () => {
  assert.equal(ticketAuditCorrelation('Owner/Hello', 7), 'owner/hello#7');
  assert.equal(ticketAuditCorrelation('owner/hello', 7), 'owner/hello#7');
  assert.doesNotMatch(ticketAuditCorrelation('Owner/Hello', 7), /[A-Z]/);
  assert.match(ticketAuditCorrelation('Owner/Hello', 7), /#7$/);
});

test('pull request correlation is lower-case and ends with #pr<number>', () => {
  assert.equal(prAuditCorrelation('Owner/Hello', 12), 'owner/hello#pr12');
  assert.doesNotMatch(prAuditCorrelation('Owner/Hello', 12), /[A-Z]/);
  assert.match(prAuditCorrelation('Owner/Hello', 12), /#pr12$/);
});

test('policy digest is the same for a different key insertion order', () => {
  const left = auditPolicyDigest('merge', { b: 2, a: 'yes', c: ['x', 'y'] });
  const right = auditPolicyDigest('merge', { c: ['x', 'y'], a: 'yes', b: 2 });
  assert.equal(left, right);
  assert.match(left, /^[0-9a-f]{64}$/);
});

test('policy digest keeps array order and changes with a value or a kind', () => {
  assert.notEqual(auditPolicyDigest('merge', { list: ['a', 'b'] }), auditPolicyDigest('merge', { list: ['b', 'a'] }));
  assert.notEqual(auditPolicyDigest('merge', { value: 1 }), auditPolicyDigest('merge', { value: 2 }));
  assert.notEqual(auditPolicyDigest('merge', { value: 1 }), auditPolicyDigest('retry', { value: 1 }));
});

test('policy digest hashes only the passed allowlisted object and no value of a key left out', () => {
  const wider = { maxBudget: 3, comment: 'raw-comment-text-must-not-appear' };
  const allowlisted = { maxBudget: wider.maxBudget };
  const digest = auditPolicyDigest('budget', allowlisted);
  assert.equal(digest, auditPolicyDigest('budget', { maxBudget: 3 }));
  assert.ok(!digest.includes('raw-comment-text-must-not-appear'));
});

test('safeAudit returns true when recordAudit returns an event', () => {
  assert.equal(safeAudit({ recordAudit: () => ({ eventId: 'a'.repeat(64) }) }, auditInput()), true);
});

test('safeAudit returns false without throwing when recordAudit returns null', () => {
  assert.equal(safeAudit({ recordAudit: () => null }, auditInput()), false);
});

test('safeAudit returns false without throwing when recordAudit throws, and never logs the input', () => {
  const logged = [];
  const logger = { error: (...args) => logged.push(args) };
  const input = auditInput({ correlationId: 'secret-correlation-marker' });
  assert.equal(
    safeAudit(
      {
        recordAudit: () => {
          throw new Error('boom');
        },
      },
      input,
      logger,
    ),
    false,
  );
  assert.equal(logged.length, 1);
  assert.ok(!JSON.stringify(logged).includes('secret-correlation-marker'));
});

test('safeAudit returns false for an input the real JobStore refuses', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'audit-context-'));
  try {
    const store = new JobStore(join(dir, 'jobs.json'), { error() {} });
    assert.equal(safeAudit(store, { correlationId: 'not-an-event' }), false);
    assert.equal(safeAudit(store, auditInput()), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the dispatcher records one observed ticket and one accepted route for a labelled ticket', async () => {
  const { jobs, dispatcher } = await build();
  const result = await dispatcher.enqueue(event('ai:ready', 7), { wake: false });
  assert.equal(result.status, 'queued');
  const events = jobs.auditSnapshot().events;
  const observed = events.filter((entry) => entry.type === 'issue');
  const accepted = events.filter((entry) => entry.type === 'route' && entry.outcome === 'accepted');
  assert.equal(observed.length, 1);
  assert.equal(accepted.length, 1);
  assert.equal(observed[0].outcome, 'observed');
  assert.equal(observed[0].source, 'forgejo');
  assert.equal(observed[0].actor, 'unknown');
  assert.equal(observed[0].reasonCode, 'observed');
  assert.equal(observed[0].correlationId, 'owner/hello#7');
  assert.deepEqual(observed[0].scope, { kind: 'ticket', repository: 'owner/hello', issue: 7 });
  assert.equal(accepted[0].correlationId, 'owner/hello#7');
  assert.equal(accepted[0].reasonCode, 'accepted');
  assert.equal(accepted[0].route, 'ai-ready');
  assert.deepEqual(accepted[0].scope, { kind: 'ticket', repository: 'owner/hello', issue: 7 });
});

test('a repeated delivery adds no second observed or accepted event and refuses the duplicate once', async () => {
  const { jobs, dispatcher } = await build();
  let last;
  for (let delivery = 0; delivery < 3; delivery += 1)
    last = await dispatcher.enqueue(event('ai:ready', 8), { wake: false });
  assert.equal(last.status, 'duplicate_job');
  await jobs.persist(ctx.clock);
  const events = jobs.auditSnapshot().events;
  assert.equal(events.filter((entry) => entry.type === 'issue').length, 1);
  assert.equal(events.filter((entry) => entry.type === 'route' && entry.outcome === 'accepted').length, 1);
  const rejected = events.filter((entry) => entry.type === 'route' && entry.outcome === 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reasonCode, 'policy');
  assert.equal(rejected[0].route, 'ai-ready');
  assert.equal(rejected[0].correlationId, 'owner/hello#8');
});

test('a confirmed conversation start records an intent and an accepted outcome linked by causationId', async () => {
  const { jobs, dispatcher } = await build();
  const result = await dispatcher.enqueue(event('ai:ready', 7), { wake: false });
  assert.equal(result.status, 'queued');

  await dispatcher.tick();

  const events = dispatchEvents(jobs);
  const intents = events.filter((entry) => entry.outcome === 'intent');
  const accepted = events.filter((entry) => entry.outcome === 'accepted');
  assert.equal(intents.length, 1);
  assert.equal(accepted.length, 1);
  assert.equal(intents[0].actor, 'system');
  assert.equal(intents[0].reasonCode, 'requested');
  assert.equal(intents[0].correlationId, 'owner/hello#7');
  assert.deepEqual(intents[0].scope, { kind: 'ticket', repository: 'owner/hello', issue: 7 });
  assert.equal(intents[0].route, 'ai-ready');
  assert.match(intents[0].attemptId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(accepted[0].attemptId, intents[0].attemptId);
  assert.equal(accepted[0].reasonCode, 'accepted');
  assert.equal(accepted[0].causationId, intents[0].eventId);
  assert.ok(accepted[0].sequence > intents[0].sequence);
});

test('a refused conversation start records an intent and a rejected outcome linked by causationId', async () => {
  const { jobs, dispatcher } = await build();
  ctx.failStarts = true;
  const result = await dispatcher.enqueue(event('ai:ready', 7), { wake: false });
  assert.equal(result.status, 'queued');

  await dispatcher.tick();

  const events = dispatchEvents(jobs);
  const intents = events.filter((entry) => entry.outcome === 'intent');
  const rejected = events.filter((entry) => entry.outcome === 'rejected');
  assert.equal(intents.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(events.filter((entry) => entry.outcome === 'accepted').length, 0);
  assert.equal(rejected[0].reasonCode, 'failed');
  assert.equal(rejected[0].causationId, intents[0].eventId);
  assert.equal(rejected[0].correlationId, 'owner/hello#7');
});

test('a start whose answer is lost leaves a durable intent with no outcome and an unpaired_intent gap after a restart', async () => {
  // A reload enforces the 30-day retention against the real clock, so the fake clock must sit near the present.
  ctx.clock = Date.now();
  const config = loadConfig(env());
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const dispatcher = createDispatcher(config, jobs, lostConnectionSend(), quiet, () => ctx.clock);
  assert.equal((await dispatcher.enqueue(event('ai:ready', 9), { wake: false })).status, 'queued');

  await dispatcher.tick();

  const job = jobs.list().find((entry) => entry.event.issue.number === 9);
  assert.equal(job.attempts, 1, 'the existing retry handling still runs');
  assert.equal(job.next_try, ctx.clock + 60_000, 'and the retry time is unchanged');
  assert.equal(job.status, 'queued');
  assert.equal(dispatchEvents(jobs).filter((entry) => entry.outcome === 'intent').length, 1);
  assert.equal(
    dispatchEvents(jobs).filter((entry) => entry.outcome === 'accepted' || entry.outcome === 'rejected').length,
    0,
    'an unanswered start records no outcome',
  );

  // The process restarts: a new store reads the same ledger and derives the incomplete evidence from it.
  const reloaded = new JobStore(join(ctx.dir, 'jobs.json'));
  await reloaded.load();
  const intents = reloaded.auditSnapshot().events.filter((entry) => entry.outcome === 'intent');
  assert.equal(intents.length, 1);
  assert.equal(
    reloaded
      .auditSnapshot()
      .events.filter(
        (entry) => entry.type === 'dispatch' && (entry.outcome === 'accepted' || entry.outcome === 'rejected'),
      ).length,
    0,
  );
  const gaps = reloaded.auditSnapshot().gaps.filter((gap) => gap.kind === 'unpaired_intent');
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].sequence, intents[0].sequence);
  assert.equal(gaps[0].correlationId, 'owner/hello#9');
  const restored = reloaded.list().find((entry) => entry.event.issue.number === 9);
  assert.equal(restored.attempts, 1, 'the reload keeps the retry count');
  assert.equal(restored.next_try, ctx.clock + 60_000);
});

test('a dry run writes no dispatch audit', async () => {
  const { jobs, dispatcher } = await build({ DRY_RUN: '1' });
  await dispatcher.enqueue(event('ai:ready', 7), { wake: false });

  await dispatcher.tick();

  assert.equal(
    jobs.list().filter((entry) => entry.status === 'dry').length,
    1,
    'a dry run judges and records as usual',
  );
  assert.equal(dispatchEvents(jobs).length, 0);
});

const forgehandsEvents = (jobs, type) =>
  jobs.auditSnapshot().events.filter((entry) => entry.type === type && entry.source === 'forgehands');

test('ten ticks under one control pause record exactly one hold event', async () => {
  const { jobs, dispatcher } = await build();
  await dispatcher.enqueue(event('ai:ready', 7), { wake: false });
  await applyControl(jobs, 'pause', { repository: 'owner/hello' }, 'test', ctx.clock);
  for (let tick = 0; tick < 10; tick += 1) await dispatcher.tick();
  const holds = forgehandsEvents(jobs, 'hold');
  assert.equal(holds.length, 1);
  assert.equal(holds[0].outcome, 'observed');
  assert.equal(holds[0].reasonCode, 'policy');
  assert.equal(holds[0].correlationId, 'owner/hello#7');
  assert.equal(jobs.list('queued').length, 1);
  assert.equal(jobs.list('running').length, 0);
});

test('lifting the pause and ticking records one release event after the hold', async () => {
  const { jobs, dispatcher } = await build();
  await dispatcher.enqueue(event('ai:ready', 7), { wake: false });
  await applyControl(jobs, 'pause', { repository: 'owner/hello' }, 'test', ctx.clock);
  await dispatcher.tick();
  await applyControl(jobs, 'resume', { repository: 'owner/hello' }, 'test', ctx.clock + 1);
  ctx.clock += 1;
  await dispatcher.tick();
  await dispatcher.tick();
  const holds = forgehandsEvents(jobs, 'hold');
  assert.equal(holds.length, 2);
  const [hold, release] = holds;
  assert.equal(hold.outcome, 'observed');
  assert.equal(release.outcome, 'accepted');
  assert.equal(release.reasonCode, 'reconciled');
  assert.notEqual(release.attemptId, hold.attemptId);
  assert.equal(release.correlationId, hold.correlationId);
  assert.equal(jobs.list('running').length, 1);
});

test('two separate error retries of one job record two retry events with distinct attempt ids', async () => {
  const t = await build({ ERROR_RETRIES: '2' });
  await t.dispatcher.enqueue(event('ai:ready', 7), { wake: false });
  for (let round = 0; round < 2; round += 1) {
    await t.dispatcher.tick();
    const job = t.jobs.list('running')[0];
    ctx.states[job.conversation_id] = 'error';
    await t.dispatcher.tick();
    ctx.clock += 60 * 60_000;
  }
  const [job] = t.jobs.list();
  assert.equal(job.error_retry, 2);
  assert.equal(job.status, 'queued');
  const retries = forgehandsEvents(t.jobs, 'retry');
  assert.equal(retries.length, 2);
  assert.notEqual(retries[0].attemptId, retries[1].attemptId);
  assert.equal(retries[0].correlationId, 'owner/hello#7');
  assert.equal(retries[1].correlationId, retries[0].correlationId);
  assert.equal(retries[0].reasonCode, 'retry');
  assert.equal(retries[0].outcome, 'accepted');
  // The retry is caused by the latest dispatch event of its job: the accepted outcome of the start that ended in the error.
  const accepted = dispatchEvents(t.jobs).filter((entry) => entry.outcome === 'accepted');
  assert.equal(retries[0].causationId, accepted[0].eventId);
});

test('repeating the watcher poll on an unchanged run adds no retry or state event', async () => {
  const t = await build();
  await t.dispatcher.enqueue(event('ai:ready', 7), { wake: false });
  await t.dispatcher.tick();
  const job = t.jobs.list('running')[0];
  ctx.states[job.conversation_id] = 'running';
  const before = t.jobs.auditSnapshot().events.length;
  for (let poll = 0; poll < 3; poll += 1) await t.dispatcher.tick();
  assert.equal(t.jobs.auditSnapshot().events.length, before);
  assert.equal(job.status, 'running');
});
