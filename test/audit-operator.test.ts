// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The operator's acts in the audit timeline: a hand-over, the answers and expiry of a decision, and the control actions (accepted and
// refused). Each event is keyed so that observing it twice, or after a restart, adds nothing; no free text of a human is ever recorded.

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { DECISION_WINDOW_MS, DecisionWorkflow } from '#src/agent/decision-workflow.js';
import {
  controlAuditInput,
  controlCorrelation,
  decisionAuditInput,
  handoverAuditInput,
} from '#src/agent/operator-audit.js';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';

const WORKER = '22222222-2222-4222-8222-222222222222';
const API = '/api/v1/repos/owner/hello';
const repo = 'owner/hello';
const quiet = { error() {}, log() {} };
const HEAD = 'a'.repeat(40);
const SECRET_REASON = 'reason-text-that-must-not-be-recorded';
let dir;
let clock;
let n = 0;

const env = (extra = {}) => ({
  FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
  OPENHANDS_API_URL: 'http://openhands:8000/',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  TICKET_PREFLIGHT: '0',
  ALLOWED_REPOS: repo,
  HUMAN_LOGIN: 'marcel',
  LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: WORKER, tier: 'free' } }),
  ERROR_RETRIES: '0',
  AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL',
  FORGE_TOKEN: 'tok-secret-value',
  FORGE_URL: 'https://forge.example',
  CONTROL_TOKEN: 'synthetic-control-token-0123',
  DATA_FILE: join(dir, 'deliveries.json'),
  ...extra,
});

const ok = (value) => ({ ok: true, status: 200, json: async () => value });

// A forge that answers the reads of the tests and keeps the comments it is given.
function forgeFake(state) {
  return async (url, request) => {
    const p = new URL(url).pathname;
    const body = request.body ? JSON.parse(request.body) : undefined;
    const get = request.method === 'GET';
    if (get && p === '/api/v1/user') return ok({ login: 'openhands' });
    if (get && p === API + '/branches/ai%2Fissue-26') return ok({ commit: { id: state.head } });
    if (get && p === API + '/issues/26') return ok({ number: 26, state: 'open', labels: state.labels });
    if (get && p === API + '/issues/26/labels') return ok(state.labels);
    if (get && p === API + '/labels')
      return ok([
        { id: 3, name: 'ai:ready' },
        { id: 9, name: 'ai:blocked' },
      ]);
    if (get && p === API + '/pulls') return ok([]);
    if (get && p === API + '/issues/26/comments') return ok(state.comments);
    if (request.method === 'POST' && p === API + '/issues/26/comments') {
      state.comments.push({
        id: 7000 + state.comments.length,
        created_at: new Date(clock).toISOString(),
        body: body.body,
        user: { login: 'openhands' },
      });
      return ok({});
    }
    if (request.method === 'POST' && p === API + '/issues/26/labels') return ok([]);
    if (request.method === 'DELETE') return ok({});
    return { ok: false, status: 404 };
  };
}

// A conversation runs until the test ends it (state.done), then it reports finished.
function fakeApi(state, runs) {
  return async (url, request) => {
    const path = new URL(url).pathname;
    runs.push({ method: request.method, path });
    if (request.method === 'POST') {
      state.done = false;
      return { ok: true, status: 201, json: async () => ({ id: 'conv-' + runs.length }) };
    }
    return ok({ execution_status: state.done ? 'finished' : 'running', metrics: null, stats: null });
  };
}

async function ledger(extra = {}) {
  const config = loadConfig(env({ DECISION_INBOX: '1', ...extra }));
  const file = join(dir, 'jobs-' + n++ + '.json');
  const jobs = new JobStore(file);
  await jobs.load();
  const state = { comments: [], labels: [{ id: 3, name: 'ai:ready' }], head: HEAD, done: false };
  const forge = forgeFake(state);
  const runs = [];
  const api = fakeApi(state, runs);
  const send = (url, request) =>
    String(url).startsWith('https://forge.example/') ? forge(url, request) : api(url, request);
  const dispatcher = createDispatcher(config, jobs, send, quiet, () => clock);
  return { config, file, jobs, dispatcher, state, runs };
}

const eventsOf = (jobs) => jobs.auditSnapshot().events;
const decisionRecord = (id = 'hb_0001') => ({
  id,
  version: 1,
  repository: repo,
  issue: 26,
  kind: 'retry_handback',
  branch: 'ai/issue-26',
  head: HEAD,
  evidence: [],
  scope: 'issue:' + repo + '#26',
  options: [{ id: 'defer', label: 'Defer', consequence: 'Changes nothing.' }],
  recommended: 'defer',
  risk: 'medium',
  policyVersion: 'handback/1',
  reason: 'handback:blocker',
  provenance: 'run:x',
  createdAt: new Date(clock).toISOString(),
  expiresAt: new Date(clock + DECISION_WINDOW_MS).toISOString(),
  status: 'pending',
  continuation: { key: 'decision:' + id, state: 'none' },
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'audit-operator-'));
  // The audit keeps 30 days from the time it is read: the test runs at the present time, so a reload keeps its events.
  clock = Date.now();
});
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

test('a decision answer is one resolution event of the ticket, by the operator, with no reason text, and a replay adds none', async () => {
  const t = await ledger();
  assert.ok((await t.jobs.createDecision(decisionRecord(), clock)).ok);
  const workflow = new DecisionWorkflow({
    config: t.config,
    forge: {
      ...forgeFake(t.state),
      agentLogin: async () => 'openhands',
      listComments: async () => t.state.comments,
      addComment: async (r, n2, body) => t.state.comments.push({ id: 1, body, user: { login: 'openhands' } }),
    },
    jobs: t.jobs,
    logger: quiet,
    now: () => clock,
    nonce: () => 'n1',
  });
  const first = await workflow.resolve(
    { id: 'hb_0001', expectedVersion: 1, option: 'defer', reason: SECRET_REASON },
    { type: 'control_token' },
  );
  assert.equal(first.outcome, 'accepted');
  const again = await workflow.resolve(
    { id: 'hb_0001', expectedVersion: 1, option: 'defer', reason: SECRET_REASON },
    { type: 'control_token' },
  );
  assert.equal(again.outcome, 'duplicate');
  const resolutions = eventsOf(t.jobs).filter((event) => event.type === 'resolution');
  assert.equal(resolutions.length, 1, 'the replay adds no event');
  assert.equal(resolutions[0].correlationId, 'owner/hello#26');
  assert.equal(resolutions[0].actor, 'operator');
  assert.equal(resolutions[0].reasonCode, 'requested');
  assert.doesNotMatch(JSON.stringify(t.jobs.auditSnapshot()), new RegExp(SECRET_REASON));
  // A restart reads the same ledger file: the same event, not a second one.
  const reloaded = new JobStore(t.file);
  await reloaded.load();
  assert.equal(eventsOf(reloaded).filter((event) => event.type === 'resolution').length, 1);
});

test('an expiry is one resolution event by the system, observed again on every tick and after a restart without a second event', async () => {
  const t = await ledger();
  assert.ok((await t.jobs.createDecision(decisionRecord(), clock)).ok);
  const workflow = new DecisionWorkflow({
    config: t.config,
    forge: forgeFake(t.state),
    jobs: t.jobs,
    logger: quiet,
    now: () => clock + DECISION_WINDOW_MS + 1,
  });
  await workflow.reconcile();
  await workflow.reconcile();
  const expiries = eventsOf(t.jobs).filter((event) => event.reasonCode === 'timeout');
  assert.equal(expiries.length, 1);
  assert.equal(expiries[0].actor, 'system');
  const reloaded = new JobStore(t.file);
  await reloaded.load();
  assert.equal(eventsOf(reloaded).filter((event) => event.reasonCode === 'timeout').length, 1);
});

test('an accepted control action is one control event of its scope, and a refused one is a rejected event', async () => {
  const t = await ledger();
  await t.dispatcher.changeControl('drain', { repository: repo }, 'deploy window');
  await t.dispatcher.changeControl('pause', {}, 'incident');
  await t.dispatcher.recordControlRefusal('resume', { route: 'ai:ready' });
  const controls = eventsOf(t.jobs).filter((event) => event.type === 'control');
  assert.equal(controls.length, 3);
  const drain = controls.find((event) => event.correlationId === controlCorrelation('drain'));
  assert.equal(drain.outcome, 'accepted');
  assert.deepEqual(drain.scope, { kind: 'repository', repository: repo });
  assert.equal(drain.repository, repo);
  const pause = controls.find((event) => event.correlationId === controlCorrelation('pause'));
  assert.deepEqual(pause.scope, { kind: 'global' }, 'a global action names no repository or ticket');
  assert.equal(pause.repository, undefined);
  const refused = controls.find((event) => event.correlationId === controlCorrelation('resume'));
  assert.equal(refused.outcome, 'rejected');
  assert.equal(refused.reasonCode, 'rejected');
  assert.doesNotMatch(JSON.stringify(controls), /deploy window|incident/, 'the operator text is not kept');
});

test('a hand-over to a human is one handover event of the ticket, and it is not a decision', async () => {
  const t = await ledger({ LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: WORKER, tier: 'free' } }) });
  await t.dispatcher.enqueue({
    type: 'issues.labeled',
    label: 'ai:ready',
    repository: { full_name: repo, clone_url: 'https://forge.example/owner/hello.git', default_branch: 'main' },
    issue: {
      number: 26,
      title: 'T',
      body: 'B',
      html_url: 'https://forge.example/owner/hello/issues/26',
      labels: ['ai:ready'],
    },
    sender: { login: 'marcel' },
  });
  await t.dispatcher.tick();
  const job = t.jobs.list()[0];
  const comments = t.state.comments;
  // The worker reports a blocker as its last comment; the run then ends and the hand-back goes to the human.
  comments.push({
    id: 4000,
    created_at: new Date(clock + 1000).toISOString(),
    body: 'Blocked: the lockfile is missing.',
    user: { login: 'openhands' },
  });
  clock += 5 * 60000;
  t.state.done = true;
  await t.dispatcher.tick();
  const handovers = eventsOf(t.jobs).filter((event) => event.type === 'handover');
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0].correlationId, 'owner/hello#26');
  assert.equal(handovers[0].actor, 'system');
  assert.doesNotMatch(JSON.stringify(handovers), /lockfile/, 'the worker text is not kept');
});

test('the audit inputs of the operator carry ids, fixed codes and the time only', () => {
  const handover = handoverAuditInput('owner/hello', 26, 'owner/hello#26:ai:ready', 5, 9);
  assert.deepEqual(
    Object.keys(handover).sort(),
    [
      'actor',
      'correlationId',
      'issue',
      'occurredAt',
      'outcome',
      'reasonCode',
      'repository',
      'scope',
      'source',
      'sourceKey',
      'type',
    ].sort(),
  );
  const control = controlAuditInput('limits_set', {}, 'accepted', 9);
  assert.match(
    control.correlationId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    'a control action names no ticket',
  );
  assert.equal(control.scope.kind, 'global');
  const decision = decisionAuditInput(decisionRecord(), 'retry', 9);
  assert.equal(decision.reasonCode, 'retry');
  assert.equal(
    decisionAuditInput(decisionRecord(), 'retry', 9).sourceKey.digest,
    decision.sourceKey.digest,
    'keyed by the decision and the transition',
  );
  assert.notEqual(decisionAuditInput(decisionRecord(), 'defer', 9).sourceKey.digest, decision.sourceKey.digest);
});
