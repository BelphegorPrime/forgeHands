// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The decision inbox (DECISION_INBOX=1): a final hand-back becomes a typed retry decision, and only HUMAN_LOGIN or a control call answers it.

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { auditMarker, DECISION_WINDOW_MS, handbackDecisionId } from '#src/agent/decision-workflow.js';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { decisionPage, parseDecisionQuery, projectDecision } from '#src/server/decision-inbox.js';
import { JobStore } from '#src/store/jobs.js';

const WORKER = '22222222-2222-4222-8222-222222222222';
const API = '/api/v1/repos/owner/hello';
const BRANCH = API + '/branches/ai%2Fissue-26';
const repo = 'owner/hello';
const quiet = { error() {} };
const IDS = { 'ai:ready': 3, 'ai:blocked': 9, 'ai:hold': 10 };
const LEVELUP =
  'Blocked by conflicting scope and acceptance requirements. A fresh checkout has no CDK npm lockfile, and npm ci exits with EUSAGE.';
const HEAD = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);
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
  MAX_CONCURRENT_PER_TIER: '2',
  ERROR_RETRIES: '0',
  AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL',
  FORGE_TOKEN: 'tok-secret-value',
  FORGE_URL: 'https://forge.example',
  DATA_FILE: join(dir, 'deliveries.json'),
  ...extra,
});

// The body and headers are there too: a capped read (the timeline of a label history) reads the stream, not json().
const ok = (value) => ({
  ok: true,
  status: 200,
  headers: new Headers(),
  body: new Blob([JSON.stringify(value ?? null)]).stream(),
  json: async () => value,
});
const event = (label, number = 26) => ({
  type: 'issues.labeled',
  label,
  repository: { full_name: repo, clone_url: 'https://forge.example/owner/hello.git', default_branch: 'main' },
  issue: {
    number,
    title: 'T',
    body: 'B',
    html_url: 'https://forge.example/owner/hello/issues/' + number,
    labels: [label],
  },
  sender: { login: 'marcel' },
});

// Puts the blocked label of the issue on or takes it off, as the forge records it: a label that is already on gives no new event.
function setBlocked(state, on, login) {
  const has = state.labels.some((label) => label.name === 'ai:blocked');
  if (has === on) return;
  if (on) state.labels.push({ id: IDS['ai:blocked'], name: 'ai:blocked' });
  else state.labels = state.labels.filter((label) => label.name !== 'ai:blocked');
  labelEvent(state, 'ai:blocked', on, login);
}

function labelEvent(state, name, on, login) {
  state.timeline.push({
    id: 100 + state.timeline.length,
    type: 'label',
    body: on ? '1' : '',
    label: { name },
    user: { login },
    created_at: new Date(clock).toISOString(),
  });
}

// The Forgejo calls of the tests, answered from the state of the test. Writes to the comments are kept, so that a listing sees them.
function fakeForge(state) {
  const calls = [];
  const send = async (url, request) => {
    const u = new URL(url);
    const body = request.body ? JSON.parse(request.body) : undefined;
    const p = u.pathname;
    calls.push({ method: request.method, path: p, body });
    const get = request.method === 'GET';
    if (get && p === '/api/v1/user') return ok({ login: 'openhands' });
    if (get && p === BRANCH) {
      // A test may change the ledger during this forge read, which is an await of the retry path.
      await state.onBranch?.();
      return ok({ commit: { id: state.head } });
    }
    if (get && p === API + '/issues/26') return ok({ number: 26, state: 'open', labels: state.labels });
    if (get && p === API + '/issues/26/labels') return ok(state.labels);
    if (get && p === API + '/labels') return ok(Object.entries(IDS).map(([name, id]) => ({ id, name })));
    if (get && p === API + '/pulls') return ok([]);
    if (get && p === API + '/issues/26/comments') return ok(state.comments);
    if (get && p === API + '/issues/26/timeline')
      return state.failTimeline
        ? { ok: false, status: 500 }
        : ok(u.searchParams.get('page') === '1' ? state.timeline : []);
    if (request.method === 'POST' && p === API + '/issues/26/comments') {
      if (state.failComments) return { ok: false, status: 500 };
      state.comments.push({
        id: 5000 + state.comments.length,
        created_at: new Date(clock).toISOString(),
        body: body.body,
        user: { login: 'openhands' },
      });
      return ok({});
    }
    if (request.method === 'POST' && p === API + '/issues/26/labels') {
      for (const id of body.labels)
        if (!state.labels.some((label) => label.id === id)) {
          const name = Object.keys(IDS).find((key) => IDS[key] === id);
          state.labels.push({ id, name });
          labelEvent(state, name, true, 'openhands');
        }
      return ok([]);
    }
    if (request.method === 'DELETE' && p.startsWith(API + '/issues/26/labels/')) {
      const id = Number(p.split('/').pop());
      state.labels = state.labels.filter((label) => label.id !== id);
      return ok({});
    }
    if (get && /\/issues\/\d+$/.test(p)) return ok({ number: Number(p.split('/').pop()), state: 'open', labels: [] });
    return { ok: false, status: 404 };
  };
  return { calls, send, writes: () => calls.filter((call) => call.method !== 'GET') };
}

// A new conversation runs until the test ends it (state.done), then it reports finished.
function fakeApi(state, runs) {
  return async (url, request) => {
    const path = new URL(url).pathname;
    runs.push({ method: request.method, path, body: request.body && JSON.parse(request.body) });
    if (request.method === 'POST') {
      state.done = false;
      return { ok: true, status: 201, json: async () => ({ id: 'conv-' + runs.length }) };
    }
    return ok({ execution_status: state.done ? 'finished' : 'running', metrics: null, stats: null });
  };
}

// A worker run on issue 26 that is followed by the test. `end(text)` writes the run's last comment and ends it.
async function setup({ extra = {}, labels = ['ai:ready'] } = {}) {
  const config = loadConfig(env({ DECISION_INBOX: '1', ...extra }));
  const jobs = new JobStore(join(dir, 'jobs-' + n++ + '.json'));
  await jobs.load();
  const state = {
    comments: [],
    timeline: [],
    failTimeline: false,
    labels: labels.map((name) => ({ id: IDS[name], name })),
    head: HEAD,
    failComments: false,
    done: false,
  };
  const runs = [];
  const forge = fakeForge(state);
  const api = fakeApi(state, runs);
  const send = (url, request) =>
    String(url).startsWith('https://forge.example/') ? forge.send(url, request) : api(url, request);
  const dispatcher = createDispatcher(config, jobs, send, quiet, () => clock);
  await dispatcher.enqueue(event('ai:ready', 26));
  await dispatcher.tick();
  const job = jobs.list()[0];
  const end = async (text) => {
    state.comments.push({
      id: 4000 + state.comments.length,
      created_at: new Date(clock + 1000).toISOString(),
      body: text,
      user: { login: 'openhands' },
    });
    clock += 5 * 60000;
    state.done = true;
    await dispatcher.tick();
  };
  const starts = () => runs.filter((call) => call.method === 'POST' && call.path.startsWith('/api/conversations'));
  const human = (id, body) => {
    state.comments.push({ id, created_at: new Date(clock).toISOString(), body, user: { login: 'marcel' } });
    return {
      type: 'issues.commented',
      repository: { full_name: repo },
      issue: { number: 26, labels: [] },
      comment: { id: String(id), login: 'marcel' },
    };
  };
  return { config, jobs, dispatcher, job, end, starts, forge, state, human, runs, send };
}

// Drives a run to its final hand-back: the blocker is the last comment of the run, and there is no escalation and no planner.
async function handedBack() {
  const t = await setup();
  await t.end(LEVELUP);
  assert.equal(t.job.result, 'handback');
  const decision = t.jobs.listDecisions()[0];
  assert.ok(decision, 'a typed decision is recorded');
  return { ...t, decision };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-decision-'));
  clock = 1_000_000;
});
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

test('the decision inbox is off by default, and on it needs Forgejo and HUMAN_LOGIN', () => {
  assert.equal(loadConfig(env({ DECISION_INBOX: undefined })).decisionInbox, false);
  assert.equal(loadConfig(env({ DECISION_INBOX: '0' })).decisionInbox, false);
  assert.equal(loadConfig(env({ DECISION_INBOX: '1' })).decisionInbox, true);
  assert.throws(() => loadConfig(env({ DECISION_INBOX: 'yes' })), /DECISION_INBOX must be 1 or 0/);
  assert.throws(() => loadConfig(env({ DECISION_INBOX: '1', HUMAN_LOGIN: '' })), /DECISION_INBOX=1 needs HUMAN_LOGIN/);
  assert.throws(() => loadConfig(env({ DECISION_INBOX: '1', FORGE: 'gitlab' })), /supported on FORGE=forgejo only/);
});

test('a final hand-back with the inbox on records one typed retry decision on the branch head, and the human is told how to answer', async () => {
  const t = await handedBack();
  assert.equal(t.decision.kind, 'retry_handback');
  assert.equal(t.decision.head, HEAD);
  assert.equal(t.decision.recommended, 'defer');
  assert.equal(t.decision.status, 'pending');
  assert.equal(t.decision.version, 1);
  assert.equal(t.decision.id, handbackDecisionId(repo, 26, t.job, 'blocker'));
  assert.equal(Date.parse(t.decision.expiresAt) - Date.parse(t.decision.createdAt), DECISION_WINDOW_MS);
  assert.deepEqual(
    t.decision.options.map((option) => option.id),
    ['retry', 'reject', 'defer'],
  );
  const posted = t.state.comments.at(-1).body;
  assert.match(posted, /A human has to look at the ticket/, 'the normal hand-over is kept');
  assert.ok(posted.includes('/decision ' + t.decision.id + ' 1 <retry|reject|defer> <reason>'));
});

test('with the inbox off a final hand-back records no decision and keeps the plain hand-over', async () => {
  const t = await setup({ extra: { DECISION_INBOX: '0' } });
  await t.end(LEVELUP);
  assert.equal(t.job.result, 'handback');
  assert.deepEqual(t.jobs.listDecisions(), []);
  assert.ok(!t.state.comments.at(-1).body.includes('/decision'));
});

test('a /decision retry from HUMAN_LOGIN resolves the decision and queues the hand-back run exactly once', async () => {
  const t = await handedBack();
  const command = '/decision ' + t.decision.id + ' 1 retry try the lockfile fix again';
  const result = await t.dispatcher.onComment(t.human(9001, command));
  assert.equal(result, 'decision_accepted');
  const record = t.jobs.getDecision(t.decision.id);
  assert.equal(record.status, 'resolved');
  assert.equal(record.resolution.option, 'retry');
  assert.equal(record.resolution.actor.type, 'forge_human');
  assert.equal(record.continuation.state, 'resumed');
  assert.equal(t.job.status, 'queued');
  await t.dispatcher.tick();
  assert.equal(t.job.status, 'running');
  assert.equal(t.starts().length, 2);
  // The same comment again, delivered twice: no second run.
  assert.equal(await t.dispatcher.onComment(t.human(9001, command)), 'decision_duplicate');
  await t.dispatcher.tick();
  assert.equal(t.starts().length, 2);
});

test('a comment that is not a strict command from HUMAN_LOGIN never answers a decision', async () => {
  const t = await handedBack();
  const id = t.decision.id;
  assert.equal(await t.dispatcher.onComment(t.human(9002, 'Please retry it, thanks')), 'decision_waiting');
  assert.equal(
    await t.dispatcher.onComment(t.human(9003, '/decision ' + id + ' 1 retry ping @openhands')),
    'decision_waiting',
  );
  assert.equal(
    await t.dispatcher.onComment(t.human(9004, '> /decision ' + id + ' 1 retry quoted')),
    'decision_waiting',
  );
  assert.equal(t.jobs.getDecision(id).status, 'pending');
  assert.equal(t.job.status, 'failed');
});

test('a comment of anybody else, or of the agent itself, is not an answer', async () => {
  const t = await handedBack();
  const command = '/decision ' + t.decision.id + ' 1 retry go';
  const stranger = t.human(9005, command);
  stranger.comment.login = 'someone';
  assert.equal(await t.dispatcher.onComment(stranger), 'decision_not_the_human');
  t.state.comments.find((c) => c.id === 9005).user = { login: 'someone' };
  assert.equal(await t.dispatcher.onComment(stranger), 'decision_not_the_human');
  const agent = t.human(9006, command);
  t.state.comments.find((c) => c.id === 9006).user = { login: 'openhands' };
  agent.comment.login = 'openhands';
  assert.equal(await t.dispatcher.onComment(agent), 'decision_not_the_human');
  assert.equal(t.jobs.getDecision(t.decision.id).status, 'pending');
});

test('a second answer with another option is a conflict, a stale version is refused, a defer starts nothing', async () => {
  const t = await handedBack();
  const id = t.decision.id;
  assert.equal(
    (
      await t.dispatcher.decisions.resolve(
        { id, expectedVersion: 2, option: 'retry', reason: 'x' },
        { type: 'control_token' },
      )
    ).outcome,
    'stale',
  );
  const deferred = await t.dispatcher.decisions.resolve(
    { id, expectedVersion: 1, option: 'defer', reason: 'later' },
    { type: 'control_token' },
  );
  assert.equal(deferred.outcome, 'accepted');
  assert.equal(deferred.record.status, 'deferred');
  await t.dispatcher.tick();
  assert.equal(t.starts().length, 1, 'nothing starts on a defer');
  const reject = await t.dispatcher.decisions.resolve(
    { id, expectedVersion: 2, option: 'reject', reason: 'no' },
    { type: 'control_token' },
  );
  assert.equal(reject.outcome, 'accepted');
  const conflict = await t.dispatcher.decisions.resolve(
    { id, expectedVersion: 3, option: 'retry', reason: 'no' },
    { type: 'control_token' },
  );
  assert.equal(conflict.outcome, 'conflict');
  assert.equal(t.jobs.getDecision(id).status, 'rejected');
});

test('a control answer to retry is audited on the forge before the run is queued, and a replay writes nothing more', async () => {
  const nonce = 'n0nce';
  const t = await handedBack();
  t.dispatcher.decisions.deps.nonce = () => nonce;
  const outcome = await t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 1, option: 'retry', reason: 'ops says so' },
    { type: 'control_token' },
  );
  assert.equal(outcome.outcome, 'accepted');
  const audit = t.state.comments.at(-1).body;
  assert.ok(audit.includes(auditMarker(nonce)), 'the audit comment carries the marker');
  assert.ok(!audit.includes(nonce), 'the nonce itself is never on the forge');
  assert.equal(t.job.status, 'queued');
  const comments = t.state.comments.length;
  await t.dispatcher.decisions.reconcile();
  assert.equal(t.state.comments.length, comments, 'no second audit comment');
  assert.equal(t.jobs.list().filter((job) => job.key === t.job.key).length, 1);
});

test('a retry whose audit comment failed is not queued until a reconcile confirms the audit', async () => {
  const nonce = 'audit-later';
  const t = await handedBack();
  t.dispatcher.decisions.deps.nonce = () => nonce;
  t.state.failComments = true;
  const outcome = await t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 1, option: 'retry', reason: 'ops says so' },
    { type: 'control_token' },
  );
  assert.equal(outcome.outcome, 'accepted', 'the answer is durable even when the audit is not');
  assert.equal(t.jobs.getDecision(t.decision.id).continuation.state, 'claimed');
  assert.equal(t.job.status, 'failed', 'nothing is queued before the audit is confirmed');
  t.state.failComments = false;
  await t.dispatcher.decisions.reconcile();
  assert.equal(t.job.status, 'queued');
  assert.equal(t.jobs.getDecision(t.decision.id).continuation.state, 'resumed');
});

// A retry is answered: its resolution and claim are one write, and the queue write is the second. This makes only the queue write fail.
// Returns the function that puts the real write back.
function failQueueWrite(t) {
  const write = t.jobs.write.bind(t.jobs);
  t.jobs.write = async (now) => {
    if (t.job.status === 'queued') throw new Error('disk full');
    return write(now);
  };
  return () => {
    t.jobs.write = write;
  };
}

test('a retry whose queue write fails leaves the job failed and the claim unchanged, in memory and on disk, and one reconcile queues it once', async () => {
  const t = await handedBack();
  const restore = failQueueWrite(t);
  const result = await t.dispatcher.onComment(t.human(9010, '/decision ' + t.decision.id + ' 1 retry try again'));
  assert.equal(result, 'decision_accepted');
  assert.equal(t.job.status, 'failed', 'the job is not queued in memory');
  assert.equal(t.job.result, 'handback');
  assert.equal(t.jobs.getDecision(t.decision.id).continuation.state, 'claimed');
  const reopened = new JobStore(t.jobs.file);
  await reopened.load();
  assert.equal(reopened.list()[0].status, 'failed', 'the job is not queued on disk');
  assert.equal(reopened.getDecision(t.decision.id).continuation.state, 'claimed');
  restore();
  await t.dispatcher.decisions.reconcile();
  await t.dispatcher.decisions.reconcile();
  assert.equal(t.job.status, 'queued');
  assert.equal(t.jobs.getDecision(t.decision.id).continuation.state, 'resumed');
  assert.equal(t.jobs.list().filter((job) => job.key === t.job.key && job.status === 'queued').length, 1);
  await t.dispatcher.tick();
  assert.equal(t.starts().length, 2, 'one fresh run starts');
});

test('a restart after the resolution but before the queue write queues the retry once, on the reopened ledger', async () => {
  const t = await handedBack();
  failQueueWrite(t);
  await t.dispatcher.onComment(t.human(9011, '/decision ' + t.decision.id + ' 1 retry try again'));
  assert.equal(t.job.status, 'failed');
  const reopened = new JobStore(t.jobs.file);
  await reopened.load();
  const restarted = createDispatcher(t.config, reopened, t.send, quiet, () => clock);
  await restarted.decisions.reconcile();
  await restarted.decisions.reconcile();
  const job = reopened.list()[0];
  assert.equal(job.status, 'queued');
  assert.equal(reopened.getDecision(t.decision.id).continuation.state, 'resumed');
  assert.equal(reopened.list().filter((entry) => entry.key === t.job.key && entry.status === 'queued').length, 1);
  await restarted.tick();
  assert.equal(t.starts().length, 2, 'one fresh run starts after the restart');
});

test('a restart after the queue write finds one queued continuation and queues nothing more', async () => {
  const t = await handedBack();
  await t.dispatcher.onComment(t.human(9012, '/decision ' + t.decision.id + ' 1 retry try again'));
  assert.equal(t.job.status, 'queued');
  const reopened = new JobStore(t.jobs.file);
  await reopened.load();
  const restarted = createDispatcher(t.config, reopened, t.send, quiet, () => clock);
  await restarted.decisions.reconcile();
  const record = reopened.getDecision(t.decision.id);
  assert.equal(record.continuation.state, 'resumed');
  assert.equal(record.continuation.jobId, t.job.key);
  assert.equal(reopened.list().filter((entry) => entry.key === t.job.key && entry.status === 'queued').length, 1);
  await restarted.tick();
  await restarted.tick();
  assert.equal(t.starts().length, 2, 'the continuation starts one run and no second one');
});

// Counts the queue writes of the ledger from now on; the decision continuation is the only caller of commitDecisionRetry in these tests.
function countQueueWrites(t) {
  const counter = { writes: 0 };
  const commit = t.jobs.commitDecisionRetry.bind(t.jobs);
  t.jobs.commitDecisionRetry = (...args) => {
    counter.writes++;
    return commit(...args);
  };
  return counter;
}

test('a claimed continuation over a queued job that carries its decision ID is acknowledged without a second queue write', async () => {
  const t = await handedBack();
  await t.dispatcher.onComment(t.human(9013, '/decision ' + t.decision.id + ' 1 retry try again'));
  assert.equal(t.job.status, 'queued');
  assert.equal(t.job.decision_id, t.decision.id, 'the queue write stored the decision ID on the job');
  // A crash lost the continuation write: the claim is back, and the queued job with its marker is still there.
  const current = t.jobs.getDecision(t.decision.id);
  await t.jobs.updateDecision(
    t.decision.id,
    current.version,
    { continuation: { state: 'claimed', updatedAt: new Date(clock).toISOString() } },
    clock,
  );
  const writes = countQueueWrites(t);
  await t.dispatcher.decisions.reconcile();
  assert.equal(t.jobs.getDecision(t.decision.id).continuation.state, 'resumed');
  assert.equal(writes.writes, 0, 'the marker acknowledges the claim, nothing is queued again');
  assert.equal(t.jobs.list().filter((job) => job.key === t.job.key && job.status === 'queued').length, 1);
  await t.dispatcher.tick();
  assert.equal(t.starts().length, 2, 'one fresh run starts');
});

test('a claimed continuation over an unrelated queued job with the same key is not acknowledged and the job is not mutated', async () => {
  const t = await handedBack();
  const restore = failQueueWrite(t);
  await t.dispatcher.onComment(t.human(9015, '/decision ' + t.decision.id + ' 1 retry try again'));
  restore();
  assert.equal(t.jobs.getDecision(t.decision.id).continuation.state, 'claimed');
  // A replacement with the same key: queued by something else, with no decision ID.
  t.job.status = 'queued';
  t.job.started = undefined;
  t.job.result = undefined;
  const before = JSON.stringify(t.job);
  const writes = countQueueWrites(t);
  await t.dispatcher.decisions.reconcile();
  assert.equal(t.jobs.getDecision(t.decision.id).continuation.state, 'failed', 'not acknowledged');
  assert.equal(JSON.stringify(t.job), before, 'the replacement job is not mutated');
  assert.equal(writes.writes, 0, 'nothing is queued');
  assert.equal(t.starts().length, 1, 'no run starts');
});

test('a source replaced during the forge read of a retry refuses the answer before it is written, and nothing is queued', async () => {
  const t = await handedBack();
  let replaced = false;
  t.state.onBranch = () => {
    if (replaced) return;
    replaced = true;
    // Same key, another start: the failed hand-back the decision was written for is gone.
    t.job.started = (t.job.started ?? 0) + 1;
  };
  const writes = countQueueWrites(t);
  const result = await t.dispatcher.onComment(t.human(9014, '/decision ' + t.decision.id + ' 1 retry try again'));
  assert.equal(result, 'decision_evidence_mismatch');
  assert.equal(replaced, true, 'the source was replaced during a forge read');
  assert.equal(writes.writes, 0, 'the replacement is not queued');
  assert.equal(t.jobs.getDecision(t.decision.id).status, 'pending', 'no answer is persisted');
  assert.equal(t.jobs.getDecision(t.decision.id).resolution, undefined);
  assert.equal(t.job.status, 'failed');
  assert.equal(t.starts().length, 1, 'no run starts');
});

test('a retry whose window ends during its forge read expires without an option and queues nothing', async () => {
  const t = await handedBack();
  let crossed = false;
  t.state.onBranch = () => {
    if (crossed) return;
    crossed = true;
    clock += DECISION_WINDOW_MS + 1000;
  };
  const writes = countQueueWrites(t);
  const result = await t.dispatcher.onComment(t.human(9015, '/decision ' + t.decision.id + ' 1 retry try again'));
  assert.equal(result, 'decision_expired');
  assert.equal(crossed, true, 'the window ended during a forge read');
  assert.equal(t.jobs.getDecision(t.decision.id).status, 'expired');
  assert.equal(t.jobs.getDecision(t.decision.id).resolution, undefined, 'no option is applied');
  assert.equal(writes.writes, 0, 'nothing is queued');
  assert.equal(t.job.status, 'failed');
  assert.equal(t.starts().length, 1, 'no run starts');
});

test('a retry is refused when the branch head moved since the hand-back, and nothing is queued', async () => {
  const t = await handedBack();
  t.state.head = NEXT;
  const outcome = await t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 1, option: 'retry', reason: 'go' },
    { type: 'control_token' },
  );
  assert.equal(outcome.outcome, 'blocked');
  assert.equal(outcome.reason, 'head_changed');
  assert.equal(t.jobs.getDecision(t.decision.id).status, 'pending');
  assert.equal(t.job.status, 'failed');
});

test('a retry is refused while the issue carries ai:hold, and the hold is never removed', async () => {
  const t = await handedBack();
  t.state.labels.push({ id: IDS['ai:hold'], name: 'ai:hold' });
  const outcome = await t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 1, option: 'retry', reason: 'go' },
    { type: 'control_token' },
  );
  assert.equal(outcome.outcome, 'blocked');
  assert.equal(outcome.reason, 'held');
  assert.ok(t.state.labels.some((label) => label.name === 'ai:hold'));
});

// The stored record is read back as a copy, so a test changes what the workflow reads by changing the copy it is given.
function withRecord(t, change) {
  const real = t.jobs.getDecision.bind(t.jobs);
  t.jobs.getDecision = (id) => {
    const record = real(id);
    if (record) change(record);
    return record;
  };
}

test('a retry is refused when the recorded hand-back policy is not the live one, and nothing is written or queued', async () => {
  const t = await handedBack();
  withRecord(t, (record) => {
    record.policyVersion = 'handback/0';
  });
  const comments = t.state.comments.length;
  const calls = t.forge.calls.length;
  const outcome = await t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 1, option: 'retry', reason: 'go' },
    { type: 'control_token' },
  );
  assert.equal(outcome.outcome, 'blocked');
  assert.equal(outcome.reason, 'policy_changed');
  assert.equal(t.jobs.listDecisions()[0].status, 'pending');
  assert.equal(t.state.comments.length, comments, 'no audit comment');
  assert.equal(t.forge.calls.length, calls, 'the policy is checked without a forge read');
  assert.equal(t.job.status, 'failed');
});

test('a retry is refused when the recorded run evidence is missing, names another head, or another run, and nothing is queued', async () => {
  const cases = [
    ['evidence_missing', (record) => (record.evidence = [])],
    [
      'evidence_mismatch',
      (record) => (record.evidence = [{ type: 'run', id: record.evidence[0].id, sha: 'c'.repeat(40) }]),
    ],
    ['evidence_mismatch', (record) => (record.provenance = 'run:other-job')],
  ];
  for (const [reason, change] of cases) {
    const t = await handedBack();
    withRecord(t, change);
    const comments = t.state.comments.length;
    const outcome = await t.dispatcher.decisions.resolve(
      { id: t.decision.id, expectedVersion: 1, option: 'retry', reason: 'go' },
      { type: 'control_token' },
    );
    assert.equal(outcome.outcome, 'blocked', reason);
    assert.equal(outcome.reason, reason);
    assert.equal(t.jobs.listDecisions()[0].status, 'pending');
    assert.equal(t.state.comments.length, comments, 'no audit comment');
    assert.equal(t.job.status, 'failed');
  }
});

test('a retry is refused when the ledger job of its recorded run is not the failed hand-back it was written for, with no forge read', async () => {
  const cases = [
    [
      'evidence_missing',
      (t) =>
        withRecord(t, (record) => {
          record.evidence = [{ type: 'run', id: 'run:gone', sha: HEAD }];
          record.provenance = 'run:gone';
        }),
    ],
    ['evidence_mismatch', (t) => withRecord(t, (record) => (record.reason = 'handback:other'))],
    ['evidence_mismatch', (t) => (t.job.event.issue.number = 27)],
    ['evidence_mismatch', (t) => (t.job.event.repository.full_name = 'owner/other')],
    ['evidence_mismatch', (t) => (t.job.event.pull_request = { number: 26 })],
    ['evidence_mismatch', (t) => (t.job.event.bot = true)],
    ['evidence_mismatch', (t) => (t.job.started = (t.job.started ?? 0) + 1)],
    ['evidence_mismatch', (t) => (t.job.status = 'queued')],
    ['evidence_mismatch', (t) => (t.job.result = 'error')],
  ];
  for (const [reason, change] of cases) {
    const t = await handedBack();
    change(t);
    const comments = t.state.comments.length;
    const calls = t.forge.calls.length;
    const outcome = await t.dispatcher.decisions.resolve(
      { id: t.decision.id, expectedVersion: 1, option: 'retry', reason: 'go' },
      { type: 'control_token' },
    );
    assert.equal(outcome.outcome, 'blocked', reason);
    assert.equal(outcome.reason, reason);
    assert.equal(t.jobs.listDecisions()[0].status, 'pending');
    assert.equal(t.state.comments.length, comments, 'no audit comment');
    assert.equal(t.forge.calls.length, calls, 'the ledger is checked without a forge read');
    assert.equal(t.starts().length, 1, 'nothing is queued');
  }
});

test('a retry is refused when the forge cannot read the branch head, and nothing is written or queued', async () => {
  const t = await handedBack();
  const real = t.forge.send;
  t.forge.send = async (url, request) =>
    request.method === 'GET' ? { ok: false, status: 503, json: async () => ({}) } : real(url, request);
  const comments = t.state.comments.length;
  const outcome = await t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 1, option: 'retry', reason: 'go' },
    { type: 'control_token' },
  );
  assert.equal(outcome.outcome, 'blocked');
  assert.equal(outcome.reason, 'forge_unavailable');
  assert.equal(t.jobs.listDecisions()[0].status, 'pending');
  assert.equal(t.jobs.listDecisions()[0].version, 1, 'the decision version is unchanged');
  assert.equal(t.state.comments.length, comments, 'no audit comment');
  assert.equal(t.starts().length, 1, 'nothing is queued');
});

test('a retry accepted before its audit is confirmed is never requeued for a replacement that reuses the job key', async () => {
  const t = await handedBack();
  t.dispatcher.decisions.deps.nonce = () => 'replaced';
  t.state.failComments = true;
  const outcome = await t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 1, option: 'retry', reason: 'go' },
    { type: 'control_token' },
  );
  assert.equal(outcome.outcome, 'accepted');
  assert.equal(t.job.status, 'failed');
  // The ledger job is replaced under the same key: another start, so another generation.
  t.job.started = (t.job.started ?? 0) + 1;
  t.state.failComments = false;
  await t.dispatcher.decisions.reconcile();
  assert.equal(t.job.status, 'failed', 'the replacement is not requeued');
  assert.equal(t.starts().length, 1, 'no run is started for it');
  assert.equal(t.jobs.getDecision(t.decision.id).continuation.state, 'failed');
});

test('an unanswered decision expires after seven days, applies no option and starts nothing', async () => {
  const t = await handedBack();
  clock += DECISION_WINDOW_MS + 1000;
  await t.dispatcher.tick();
  assert.equal(t.jobs.getDecision(t.decision.id).status, 'expired');
  assert.equal(t.jobs.getDecision(t.decision.id).resolution, undefined);
  assert.equal(t.job.status, 'failed');
  assert.equal(t.starts().length, 1);
});

test('an invalid resolve input is refused with its field name and changes nothing', async () => {
  const t = await handedBack();
  const outcome = await t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 1, option: 'approve', reason: 'x' },
    { type: 'control_token' },
  );
  assert.deepEqual([outcome.outcome, outcome.reason], ['invalid', 'option']);
  const multi = await t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 1, option: 'retry', reason: 'a\nb' },
    { type: 'control_token' },
  );
  assert.deepEqual([multi.outcome, multi.reason], ['invalid', 'reason']);
  assert.equal(t.jobs.getDecision(t.decision.id).status, 'pending');
});

test('a comment on an issue without a typed decision keeps the legacy restart path', async () => {
  const t = await setup();
  const result = await t.dispatcher.decisions.onNativeComment(t.human(9010, 'hello'));
  assert.equal(result, null);
});

test('a deferred decision expires at its original deadline when answered at the boundary, without queueing a retry', async () => {
  const t = await handedBack();
  const deadline = Date.parse(t.decision.expiresAt);
  clock = deadline - 1;
  const deferred = await t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 1, option: 'defer', reason: 'later' },
    { type: 'control_token' },
  );
  assert.equal(deferred.outcome, 'accepted');
  assert.equal(t.jobs.getDecision(t.decision.id).status, 'deferred');
  assert.equal(t.jobs.getDecision(t.decision.id).expiresAt, t.decision.expiresAt, 'defer does not extend expiry');
  clock = deadline;
  const answer = await t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 2, option: 'retry', reason: 'go' },
    { type: 'control_token' },
  );
  assert.equal(answer.outcome, 'expired');
  assert.equal(answer.reason, 'expired');
  const record = t.jobs.getDecision(t.decision.id);
  assert.equal(record.status, 'expired');
  assert.equal(record.expiresAt, t.decision.expiresAt);
  assert.equal(record.resolution.option, 'defer');
  assert.equal(record.continuation.state, 'none');
  assert.equal(t.job.status, 'failed');
  assert.equal(t.starts().length, 1);
  await t.dispatcher.tick();
  assert.equal(t.starts().length, 1, 'expiry queues no retry');
});

test('reconcile expires an overdue deferred decision on its own record without applying a new option or starting a run', async () => {
  const t = await handedBack();
  const deadline = Date.parse(t.decision.expiresAt);
  clock = deadline - 1;
  const deferred = await t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 1, option: 'defer', reason: 'later' },
    { type: 'control_token' },
  );
  assert.equal(deferred.outcome, 'accepted');
  assert.equal(deferred.record.status, 'deferred');
  assert.equal(deferred.record.expiresAt, t.decision.expiresAt);
  clock = deadline;
  await t.dispatcher.decisions.reconcile();
  const record = t.jobs.getDecision(t.decision.id);
  assert.equal(record.status, 'expired');
  assert.equal(record.resolution.option, 'defer');
  assert.equal(record.continuation.state, 'none');
  assert.equal(record.expiresAt, t.decision.expiresAt);
  assert.equal(t.job.status, 'failed');
  assert.equal(t.starts().length, 1);
  assert.equal(t.jobs.list().filter((job) => job.status === 'queued').length, 0);
  await t.dispatcher.tick();
  assert.equal(t.starts().length, 1);
});

test('the real inbox projection keeps a deferred decision pending before the cutoff and reads it expired at the cutoff without a write', async () => {
  const t = await handedBack();
  const deadline = Date.parse(t.decision.expiresAt);
  clock = deadline - 1;
  const deferred = await t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 1, option: 'defer', reason: 'later' },
    { type: 'control_token' },
  );
  assert.equal(deferred.outcome, 'accepted');
  const before = t.jobs.getDecision(t.decision.id);
  const config = { ...t.config, decisionInbox: true };
  const open = projectDecision(config, before, deadline - 1);
  assert.equal(open.status, 'deferred');
  assert.equal(open.resolvable, true);
  assert.deepEqual(
    decisionPage(config, [before], parseDecisionQuery('').query, deadline - 1).items.map((item) => item.id),
    [t.decision.id],
  );
  const expired = projectDecision(config, before, deadline);
  assert.equal(expired.status, 'expired');
  assert.equal(expired.resolvable, false);
  assert.equal(decisionPage(config, [before], parseDecisionQuery('').query, deadline).items.length, 0);
  const history = decisionPage(config, [before], parseDecisionQuery('view=history').query, deadline);
  assert.deepEqual(
    history.items.map((item) => [item.id, item.status]),
    [[t.decision.id, 'expired']],
  );
  assert.deepEqual(t.jobs.getDecision(t.decision.id), before, 'the projection persists nothing');
});

test('reconcile leaves an answered terminal decision unexpired past its original deadline', async () => {
  const t = await handedBack();
  const outcome = await t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 1, option: 'reject', reason: 'no' },
    { type: 'control_token' },
  );
  assert.equal(outcome.outcome, 'accepted');
  clock = Date.parse(t.decision.expiresAt);
  await t.dispatcher.decisions.reconcile();
  assert.equal(t.jobs.getDecision(t.decision.id).status, 'rejected');
});

// Lets the pending promise chain of the answers run up to their next forge await.
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('a same-ID answer waits for the answer in flight and sees its persisted result without repeating the retry checks', async () => {
  const t = await handedBack();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let branchReads = 0;
  t.state.onBranch = async () => {
    branchReads += 1;
    if (branchReads === 1) await gate;
  };
  const command = { id: t.decision.id, expectedVersion: 1, option: 'retry', reason: 'go' };
  const winner = t.dispatcher.decisions.resolve(command, { type: 'control_token' });
  await settle();
  const contender = t.dispatcher.decisions.resolve(command, { type: 'control_token' });
  await settle();
  assert.equal(branchReads, 1, 'the contender does not check the forge while the winner is in flight');
  release();
  const first = await winner;
  const readsForWinner = branchReads;
  const second = await contender;
  assert.equal(first.outcome, 'accepted');
  assert.equal(second.outcome, 'duplicate', 'the contender reads the persisted winner');
  assert.equal(branchReads, readsForWinner, 'the contender repeats no retry check');
  assert.equal(t.jobs.getDecision(t.decision.id).resolution.option, 'retry');
});

test('an answer to one decision ID does not block an answer to another ID while a forge check is in flight', async () => {
  const t = await handedBack();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  t.state.onBranch = () => gate;
  const pending = t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 1, option: 'retry', reason: 'go' },
    { type: 'control_token' },
  );
  await settle();
  const other = await t.dispatcher.decisions.resolve(
    { id: 'hb_unknown', expectedVersion: 1, option: 'defer', reason: 'x' },
    { type: 'control_token' },
  );
  assert.equal(other.outcome, 'not_found', 'an unrelated ID is answered while the first is still gated');
  release();
  assert.equal((await pending).outcome, 'accepted');
});

test('a retry whose deadline passes during its forge check expires with no retry audit and no queued run', async () => {
  const t = await handedBack();
  const deadline = Date.parse(t.decision.expiresAt);
  const audits = [];
  const record = t.jobs.recordAudit.bind(t.jobs);
  t.jobs.recordAudit = (input) => {
    audits.push(input);
    return record(input);
  };
  t.state.onBranch = () => {
    clock = deadline;
  };
  const outcome = await t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 1, option: 'retry', reason: 'go' },
    { type: 'control_token' },
  );
  assert.equal(outcome.outcome, 'expired');
  const stored = t.jobs.getDecision(t.decision.id);
  assert.equal(stored.status, 'expired');
  assert.equal(stored.resolution, undefined, 'no option is applied');
  assert.equal(stored.continuation.state, 'none');
  assert.ok(
    audits.every((input) => input.reasonCode !== 'retry'),
    'no retry audit is written',
  );
  assert.equal(t.job.status, 'failed');
  await t.dispatcher.tick();
  assert.equal(t.starts().length, 1, 'no run is queued');
});

test('a competing answer based on the version a deferral superseded is a conflict, and a version never current is stale', async () => {
  const t = await handedBack();
  const id = t.decision.id;
  const defer = await t.dispatcher.decisions.resolve(
    { id, expectedVersion: 1, option: 'defer', reason: 'later' },
    { type: 'control_token' },
  );
  assert.equal(defer.outcome, 'accepted');
  const competitor = await t.dispatcher.decisions.resolve(
    { id, expectedVersion: 1, option: 'reject', reason: 'no' },
    { type: 'control_token' },
  );
  assert.equal(competitor.outcome, 'conflict');
  assert.equal(competitor.reason, 'closed');
  const unrelated = await t.dispatcher.decisions.resolve(
    { id, expectedVersion: 5, option: 'reject', reason: 'no' },
    { type: 'control_token' },
  );
  assert.equal(unrelated.outcome, 'stale');
  assert.equal(t.jobs.getDecision(id).status, 'deferred');
});

// A /decision retry from HUMAN_LOGIN, queued: the blocked label of the hand-back is on the issue, as a real hand-over leaves it.
async function queuedRetry() {
  const t = await handedBack();
  assert.ok(t.state.labels.some((label) => label.name === 'ai:blocked'));
  const command = '/decision ' + t.decision.id + ' 1 retry try again';
  assert.equal(await t.dispatcher.onComment(t.human(9100, command)), 'decision_accepted');
  assert.equal(t.job.status, 'queued');
  return t;
}

test('a queued retry is started when the issue keeps only the block of its own hand-back', async () => {
  const t = await queuedRetry();
  await t.dispatcher.tick();
  assert.equal(t.job.status, 'running');
  assert.equal(t.starts().length, 2);
});

test('a queued retry whose issue gets ai:hold after the queue write is not started until the hold is gone', async () => {
  const t = await queuedRetry();
  t.state.labels.push({ id: IDS['ai:hold'], name: 'ai:hold' });
  await t.dispatcher.tick();
  assert.equal(t.job.status, 'queued', 'the held retry stays queued');
  assert.equal(t.starts().length, 1, 'no second run while the hold is on');
  t.state.labels = t.state.labels.filter((label) => label.name !== 'ai:hold');
  await t.dispatcher.tick();
  assert.equal(t.job.status, 'running');
  assert.equal(t.starts().length, 2);
});

test('a queued retry whose branch head moved after the queue write is not started', async () => {
  const t = await queuedRetry();
  t.state.head = NEXT;
  await t.dispatcher.tick();
  assert.equal(t.job.status, 'queued');
  assert.equal(t.starts().length, 1, 'the moved head starts nothing');
});

// The hand-back comment that names the decision stays on the issue in all of these: it does not make a later block this hand-back's.
const laterBlocks = {
  'was taken off and put on again by a human': (t) => {
    setBlocked(t.state, false, 'marcel');
    setBlocked(t.state, true, 'marcel');
  },
  'was taken off and put on again by ForgeHands': (t) => {
    setBlocked(t.state, false, 'marcel');
    setBlocked(t.state, true, 'openhands');
  },
  'stands for a later hand-over that found the label on': (t) => {
    clock += 1000;
    t.dispatcher.noteTicket(repo + '#26', { blocked_at: clock });
  },
  'has no recorded origin': (t) => {
    t.job.handback_block = undefined;
  },
  'has an unreadable label history': (t) => {
    t.state.failTimeline = true;
  },
};
for (const [what, change] of Object.entries(laterBlocks))
  test('a queued retry whose block ' + what + ' is not started until the label is off', async () => {
    const t = await queuedRetry();
    change(t);
    assert.ok(t.state.comments.some((entry) => entry.body.includes(t.decision.id)));
    await t.dispatcher.tick();
    assert.equal(t.job.status, 'queued');
    assert.equal(t.starts().length, 1, 'a block of another origin refuses the start');
    setBlocked(t.state, false, 'marcel');
    await t.dispatcher.tick();
    assert.equal(t.job.status, 'running');
    assert.equal(t.starts().length, 2);
  });

test('a blocked label that was on before the hand-back is not taken for its block', async () => {
  const t = await setup();
  setBlocked(t.state, true, 'marcel');
  await t.end(LEVELUP);
  const decision = t.jobs.listDecisions()[0];
  assert.equal(t.job.handback_block, undefined);
  assert.equal(
    await t.dispatcher.onComment(t.human(9101, '/decision ' + decision.id + ' 1 retry go')),
    'decision_accepted',
  );
  await t.dispatcher.tick();
  assert.equal(t.job.status, 'queued');
  assert.equal(t.starts().length, 1);
});

test('the recorded block of a hand-back survives a restart', async () => {
  const t = await queuedRetry();
  await t.jobs.persist(clock);
  const again = new JobStore(t.jobs.file);
  await again.load();
  assert.deepEqual(again.list()[0].handback_block, t.job.handback_block);
  await createDispatcher(t.config, again, t.send, quiet, () => clock).tick();
  assert.equal(again.list()[0].status, 'running');
  assert.equal(t.starts().length, 2);
});

test('a refused queued retry does not stop another queued job from starting in the same pass', async () => {
  const t = await queuedRetry();
  t.state.labels.push({ id: IDS['ai:hold'], name: 'ai:hold' });
  await t.dispatcher.enqueue(event('ai:ready', 27));
  await t.dispatcher.tick();
  assert.equal(t.job.status, 'queued', 'the held retry is skipped');
  assert.equal(t.starts().length, 2, 'the other ticket still starts');
});

test('a control audit comment with the right marker but other text does not confirm the retry', async () => {
  const nonce = 'n0nce-payload';
  const t = await handedBack();
  t.dispatcher.decisions.deps.nonce = () => nonce;
  t.state.failComments = true;
  const outcome = await t.dispatcher.decisions.resolve(
    { id: t.decision.id, expectedVersion: 1, option: 'retry', reason: 'ops says so' },
    { type: 'control_token' },
  );
  assert.equal(outcome.outcome, 'accepted');
  assert.equal(t.job.status, 'failed', 'nothing is queued before the audit is confirmed');
  // A comment of ForgeHands that carries the marker but not the audit text is not the audit.
  t.state.comments.push({
    id: 7100,
    created_at: new Date(clock).toISOString(),
    body: 'note ' + '<!-- forgehands-decision-audit:' + auditMarker(nonce) + ' -->',
    user: { login: 'openhands' },
  });
  await t.dispatcher.decisions.reconcile();
  assert.equal(t.job.status, 'failed', 'the marker alone does not confirm the audit');
  assert.equal(t.jobs.getDecision(t.decision.id).continuation.state, 'claimed');
  // Once the audit can be written, the exact text is posted and confirmed, and the retry is queued once.
  t.state.failComments = false;
  await t.dispatcher.decisions.reconcile();
  assert.equal(t.job.status, 'queued');
  assert.equal(t.jobs.getDecision(t.decision.id).continuation.state, 'resumed');
  assert.ok(t.state.comments.at(-1).body.includes('recorded decision ' + t.decision.id));
});
