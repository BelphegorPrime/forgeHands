// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// POST /api/decisions/resolve over real loopback HTTP: the control bearer only, the browser refusal, the exact body, the status codes, and
// replay and concurrent answers through the real ledger and workflow.

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { HANDBACK_POLICY, handbackDecisionId } from '#src/agent/decision-workflow.js';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { createApp } from '#src/server/app.js';
import { browserRequest, decodeResolveBody } from '#src/server/decision-api.js';
import { DeliveryStore } from '#src/store/deliveries.js';
import { JobStore } from '#src/store/jobs.js';

const REPO = '/api/v1/repos/owner/repo';
const CONTROL = 'synthetic-control-token-0123';
const STATUS = 'synthetic-status-token-0123';
const NOW = Date.UTC(2026, 0, 10, 12);
const env = {
  FORGE_WEBHOOK_SECRET: 'synthetic-forge-webhook',
  ALLOWED_REPOS: 'owner/repo',
  FORGE_URL: 'http://forge.test',
  FORGE_TOKEN: 'forge-token-synthetic',
  OPENHANDS_API_URL: 'http://agent.test',
  OPENHANDS_API_KEY: 'agent-token-synthetic',
  HUMAN_LOGIN: 'marcel',
  LABEL_ROUTES: '{"ai:ready":{"profile":"22222222-2222-4222-8222-222222222222"}}',
  DECISION_INBOX: '1',
  CONTROL_TOKEN: CONTROL,
  STATUS_TOKEN: STATUS,
};
const auth = { authorization: 'Bearer ' + CONTROL, 'content-type': 'application/json' };

function request(id = 'hb_0001') {
  return {
    id,
    kind: 'retry_handback',
    repository: 'owner/repo',
    issue: 1,
    branch: 'ai/issue-1',
    head: 'c'.repeat(40),
    evidence: [{ type: 'run', id: 'owner/repo#1:ai:ready', sha: 'c'.repeat(40) }],
    scope: 'issue:owner/repo#1',
    options: [
      { id: 'retry', label: 'Retry', consequence: 'Starts once more.' },
      { id: 'reject', label: 'Reject', consequence: 'Nothing runs.' },
      { id: 'defer', label: 'Defer', consequence: 'Changes nothing.' },
    ],
    recommended: 'defer',
    risk: 'medium',
    policyVersion: 'handback/1',
    reason: 'handback:blocker',
    provenance: 'run:owner/repo#1:ai:ready',
    createdAt: new Date(NOW - 1000).toISOString(),
    expiresAt: new Date(NOW + 7 * 24 * 3600 * 1000).toISOString(),
  };
}

// The forge is a stub that accepts every write: the audit comment of a control answer is written through it.
async function serve(t: TestContext, extra: NodeJS.ProcessEnv = {}, { seedDecision = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'decision-api-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = loadConfig({ ...env, ...extra, DATA_FILE: join(dir, 'deliveries.json') });
  const jobs = new JobStore(join(dir, 'jobs.json'));
  await jobs.load();
  if (seedDecision) assert.ok((await jobs.createDecision(request(), NOW)).ok);
  const quiet = { error() {}, log() {} };
  // The forge keeps its comments, so a retry can read back the audit comment it wrote; the branch head and the issue are the decision's.
  const forgeComments = [];
  const upstream = async (url, init) => {
    const method = String(init?.method).toUpperCase();
    const path = new URL(url).pathname;
    const reply = (value, status = 200) => ({ ok: true, status, json: async () => value });
    if (method === 'GET' && path === '/api/v1/user') return reply({ login: 'openhands' });
    if (method === 'GET' && path === REPO + '/branches/ai%2Fissue-1') return reply({ commit: { id: 'c'.repeat(40) } });
    if (method === 'GET' && path === REPO + '/issues/1') return reply({ number: 1, state: 'open', labels: [] });
    if (path === REPO + '/issues/1/comments') {
      if (method === 'POST') {
        forgeComments.push({
          id: forgeComments.length + 1,
          body: JSON.parse(init.body).body,
          user: { login: 'openhands' },
        });
        return reply({}, 201);
      }
      return reply(forgeComments);
    }
    return reply({}, 201);
  };
  const dispatcher = createDispatcher(config, jobs, upstream, quiet, () => NOW);
  const server = createApp(config, new DeliveryStore(config.dataFile), upstream, quiet, dispatcher);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address();
  const post = (body, headers = auth) =>
    fetch(`http://127.0.0.1:${port}/api/decisions/resolve`, {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return { post, jobs, config, forgeComments, dispatcher };
}

const answer = (overrides = {}) => ({
  id: 'hb_0001',
  expectedVersion: 1,
  option: 'defer',
  reason: 'later',
  ...overrides,
});

test('the resolve route answers 200 with the sanitized decision for the control bearer, and records the answer', async (t) => {
  const { post, jobs } = await serve(t);
  const response = await post(answer({ option: 'defer', reason: 'wait for the operator' }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), null, 'no CORS for the mutation');
  const text = await response.text();
  assert.doesNotMatch(text, /wait for the operator|control_token|audit|resolution/);
  const body = JSON.parse(text);
  assert.equal(body.decision.status, 'deferred');
  assert.equal(body.decision.version, 2);
  assert.equal(jobs.getDecision('hb_0001').resolution.actor.type, 'control_token');
});

test('the status token and the missing or wrong bearer are refused with 401, the route is bearer-only', async (t) => {
  const { post, jobs } = await serve(t);
  assert.equal((await post(answer(), { 'content-type': 'application/json' })).status, 401);
  assert.equal((await post(answer(), { ...auth, authorization: 'Bearer nope' })).status, 401);
  const status = await post(answer(), { ...auth, authorization: 'Bearer ' + STATUS });
  assert.equal(status.status, 401, 'the status token does not write');
  assert.equal(jobs.getDecision('hb_0001').status, 'pending');
});

test('a browser request, with an Origin or cross-site Fetch Metadata, is refused with 403', async (t) => {
  const { post, jobs } = await serve(t);
  assert.equal((await post(answer(), { ...auth, origin: 'https://forge.test' })).status, 403);
  assert.equal((await post(answer(), { ...auth, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post(answer(), { ...auth, 'sec-fetch-site': 'same-site' })).status, 403);
  assert.equal(jobs.getDecision('hb_0001').status, 'pending');
  assert.equal(browserRequest({}), false, 'an API client without Origin is allowed');
});

test('the body takes exactly the four fields with the fixed types and refuses anything else with 400', async (t) => {
  const { post, jobs } = await serve(t);
  const cases = [
    answer({ actor: 'marcel' }),
    answer({ MERGE_POLICY: 'auto' }),
    answer({ option: 'approve' }),
    answer({ expectedVersion: '1' }),
    answer({ expectedVersion: 0 }),
    answer({ expectedVersion: 1.5 }),
    answer({ reason: '   ' }),
    answer({ reason: 'two\nlines' }),
    answer({ reason: 'x'.repeat(501) }),
    answer({ reason: 'token ' + CONTROL }),
    answer({ reason: 'Bearer abc' }),
  ];
  for (const body of cases) assert.equal((await post(body)).status, 400, JSON.stringify(body).slice(0, 80));
  assert.equal((await post('{"id":')).status, 400, 'invalid JSON');
  assert.equal((await post(['x'])).status, 400, 'an array is not an object');
  const { id, ...missing } = answer();
  assert.equal((await post(missing)).status, 400, 'a missing field');
  const wrongType = await post(answer(), { ...auth, 'content-type': 'text/plain' });
  assert.equal(wrongType.status, 400);
  assert.equal(jobs.getDecision('hb_0001').status, 'pending', 'no refused body changes the decision');
  const leak = await (await post(answer({ reason: 'token ' + CONTROL }))).text();
  assert.doesNotMatch(leak, new RegExp(CONTROL));
});

test('a stale version, a replay and a different answer to a closed decision are 409 with fixed reasons', async (t) => {
  const { post } = await serve(t);
  const stale = await post(answer({ expectedVersion: 5 }));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error, 'stale');
  assert.equal((await post(answer({ option: 'reject', reason: 'no' }))).status, 200);
  const replay = await post(answer({ option: 'reject', reason: 'no', expectedVersion: 2 }));
  assert.equal(replay.status, 409);
  assert.equal((await replay.json()).error, 'replay');
  const conflict = await post(answer({ option: 'defer', reason: 'changed my mind', expectedVersion: 2 }));
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error, 'conflict');
  const unknown = await post(answer({ id: 'hb_9999' }));
  assert.equal(unknown.status, 404);
});

test('concurrent conflicting answers persist exactly one of them, and the loser is a conflict', async (t) => {
  const { post, jobs } = await serve(t);
  const responses = await Promise.all([
    post(answer({ option: 'reject', reason: 'no' })),
    post(answer({ option: 'defer', reason: 'later' })),
  ]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
  const loser = responses.find((r) => r.status === 409);
  assert.equal((await loser.json()).error, 'conflict', 'a competing answer is not a generic stale version');
  const winner = await responses.find((r) => r.status === 200).json();
  const persisted = jobs.getDecision('hb_0001');
  assert.equal(persisted.version, 2);
  assert.equal(persisted.status, winner.decision.status, 'the persisted decision is the winner');
});

test('a retry replayed over HTTP is one resolution, one audit comment and one queued run', async (t) => {
  const { post, jobs, forgeComments, dispatcher } = await serve(t, {}, { seedDecision: false });
  const key = 'owner/repo#1:ai:ready';
  const job = {
    id: 'job-1',
    key,
    label: 'ai:ready',
    status: 'failed',
    result: 'handback',
    created: NOW,
    started: NOW - 1000,
    attempts: 1,
    event: { type: 'issues.labeled', repository: { full_name: 'owner/repo' }, issue: { number: 1 } },
  };
  jobs.jobs.set(key, job);
  const decision = await dispatcher.decisions.openHandback(job, 'blocker');
  assert.ok(decision, 'the source hand-back decision is recorded');
  assert.equal(decision.id, handbackDecisionId('owner/repo', 1, job, 'blocker'));
  assert.equal(decision.head, 'c'.repeat(40));
  assert.equal(decision.policyVersion, HANDBACK_POLICY);
  assert.deepEqual(decision.evidence, [{ type: 'run', id: key, sha: 'c'.repeat(40) }]);
  const retry = answer({ id: decision.id, option: 'retry', reason: 'try again', expectedVersion: 1 });
  const first = await post(retry);
  assert.equal(first.status, 200);
  assert.equal(job.status, 'queued');
  const auditComments = forgeComments.length;
  assert.equal(auditComments, 1, 'the control answer is audited on the forge once');
  const replay = await post(retry);
  assert.equal(replay.status, 409);
  assert.equal((await replay.json()).error, 'replay');
  assert.equal(forgeComments.length, auditComments, 'no second audit comment');
  assert.equal(job.status, 'queued', 'no second queue transition');
  assert.equal(jobs.list().filter((entry) => entry.key === key).length, 1);
  const record = jobs.getDecision(decision.id);
  assert.equal(record.status, 'resolved');
  assert.equal(record.resolution.option, 'retry');
  assert.equal(record.continuation.state, 'resumed');
});

test('the route is absent unless DECISION_INBOX=1 and a CONTROL_TOKEN are set, and a CONTROL_TOKEN equal to a credential stops the start', async (t) => {
  const off = await serve(t, { DECISION_INBOX: '0' });
  assert.equal((await off.post(answer())).status, 404);
  const { CONTROL_TOKEN, ...rest } = env;
  const noToken = await serve(t, { ...rest, CONTROL_TOKEN: undefined, DECISION_INBOX: '1' });
  assert.equal((await noToken.post(answer())).status, 404);
  assert.throws(
    () => loadConfig({ ...env, CONTROL_TOKEN: env.FORGE_TOKEN, DATA_FILE: '/tmp/x.json' }),
    /CONTROL_TOKEN must not equal FORGE_TOKEN/,
  );
  assert.doesNotThrow(() =>
    loadConfig({ ...env, DECISION_INBOX: '0', CONTROL_TOKEN: env.FORGE_TOKEN, DATA_FILE: '/tmp/x.json' }),
  );
});

test('the body decoder keeps only the closed fields and refuses a reason that names a credential without echoing it', () => {
  const ok = decodeResolveBody(JSON.stringify(answer({ reason: '  fine  ' })), [CONTROL]);
  assert.deepEqual(ok, { ok: true, input: { id: 'hb_0001', expectedVersion: 1, option: 'defer', reason: 'fine' } });
  const refused = decodeResolveBody(JSON.stringify(answer({ reason: 'see ' + CONTROL })), [CONTROL]);
  assert.deepEqual(refused, { ok: false, error: 'reason_refused' });
  assert.doesNotMatch(JSON.stringify(refused), new RegExp(CONTROL));
});
