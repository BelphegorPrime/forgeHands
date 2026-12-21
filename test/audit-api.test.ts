// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The private audit timeline, its export and the replay, over real HTTP on loopback: the access gate, the query and cursor rules,
// the NDJSON encoding, and what an error response may and may not echo.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { createApp } from '#src/server/app.js';
import { StatusSessions } from '#src/server/auth.js';
import { answerAudit } from '#src/server/audit.js';
import { DeliveryStore } from '#src/store/deliveries.js';
import { JobStore } from '#src/store/jobs.js';

const statusToken = 'synthetic-status-token';
const bearer = { authorization: `Bearer ${statusToken}` };
const env = {
  FORGE_WEBHOOK_SECRET: 'synthetic-forge-webhook',
  ALLOWED_REPOS: 'owner/repo',
  FORGE_URL: 'http://forge.test',
  FORGE_TOKEN: 'forge-token',
  OPENHANDS_API_URL: 'http://agent.test',
  OPENHANDS_API_KEY: 'agent-token',
  LABEL_ROUTES: '{"ai:ready":{"profile":"22222222-2222-4222-8222-222222222222"}}',
};

const observed = (issue, overrides = {}) => ({
  sourceKey: { producer: 'forgejo', repository: 'owner/repo', issue },
  correlationId: `owner/repo#${issue}`,
  repository: 'owner/repo',
  issue,
  actor: 'unknown',
  source: 'forgejo',
  type: 'issue',
  outcome: 'observed',
  reasonCode: 'observed',
  occurredAt: Date.UTC(2026, 0, 2, 12) + issue * 1000,
  ...overrides,
});

// A real JobStore with the given issues committed to its audit timeline (sequences 1..n in input order).
async function seeded(t: TestContext, issues: number[]) {
  const dir = await mkdtemp(join(tmpdir(), 'audit-api-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const jobs = new JobStore(join(dir, 'jobs.json'));
  await jobs.load();
  for (const issue of issues) assert.ok(jobs.recordAudit(observed(issue)));
  await jobs.persist(Date.UTC(2026, 0, 3));
  return { dir, jobs };
}

async function serve(t: TestContext, extra: NodeJS.ProcessEnv, issues: number[] = []) {
  const dir = await mkdtemp(join(tmpdir(), 'audit-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = loadConfig({ ...env, ...extra, DATA_FILE: join(dir, 'deliveries.json') });
  const jobsDir = join(dir, 'ledger');
  await mkdir(jobsDir);
  const jobs = new JobStore(join(jobsDir, 'jobs.json'));
  await jobs.load();
  for (const issue of issues) assert.ok(jobs.recordAudit(observed(issue)));
  if (issues.length) await jobs.persist(Date.UTC(2026, 0, 3));
  const quiet = { error() {}, log() {} };
  const upstream = async () => {
    throw new Error('unexpected upstream request');
  };
  const dispatcher = createDispatcher(config, jobs, upstream, quiet, () => Date.UTC(2026, 0, 3));
  const server = createApp(config, new DeliveryStore(config.dataFile), upstream, quiet, dispatcher);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  const get = (path, headers = {}) => fetch(`http://127.0.0.1:${address.port}${path}`, { headers });
  return { get, jobs, dispatcher };
}

test('the audit timeline is closed without a status token, even when STATUS_PUBLIC is set', async (t) => {
  const { get } = await serve(t, { STATUS_PUBLIC: '1' }, [1]);
  const response = await get('/api/audit');
  assert.equal(response.status, 403);
  assert.doesNotMatch(await response.text(), /eventId|owner\/repo/);
});

test('a missing or wrong bearer token gets 401 and no event, with the status token configured', async (t) => {
  const { get } = await serve(t, { STATUS_TOKEN: statusToken }, [1]);
  assert.equal((await get('/api/audit')).status, 401);
  const wrong = await get('/api/audit', { authorization: 'Bearer nope' });
  assert.equal(wrong.status, 401);
  assert.doesNotMatch(await wrong.text(), /eventId/);
  const right = await get('/api/audit', bearer);
  assert.equal(right.status, 200);
  assert.equal(right.headers.get('cache-control'), 'no-store');
  assert.equal((await right.json()).events.length, 1);
});

test('the timeline pages events in sequence order and a cursor continues it without repeats', async (t) => {
  const { get } = await serve(t, { STATUS_TOKEN: statusToken }, [1, 2, 3, 4, 5]);
  const seen = [];
  let cursor = null;
  for (let page = 0; page < 5; page++) {
    const suffix = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const body = await (await get(`/api/audit?limit=2${suffix}`, bearer)).json();
    seen.push(...body.events.map((event) => event.sequence));
    cursor = body.nextCursor;
    if (!cursor) break;
  }
  assert.deepEqual(seen, [1, 2, 3, 4, 5]);
});

test('a cursor that was changed, or used with another filter, is refused with 400', async (t) => {
  const { get } = await serve(t, { STATUS_TOKEN: statusToken }, [1, 2, 3]);
  const first = await (await get('/api/audit?limit=1', bearer)).json();
  const cursor = first.nextCursor;
  const tampered = cursor.slice(0, -1) + (cursor.endsWith('A') ? 'B' : 'A');
  assert.equal((await get(`/api/audit?limit=1&cursor=${tampered}`, bearer)).status, 400);
  const otherFilter = await get(`/api/audit?limit=1&repository=owner/repo&cursor=${cursor}`, bearer);
  assert.equal(otherFilter.status, 400);
  assert.equal((await otherFilter.json()).error, 'invalid_cursor');
});

test('malformed parameters are refused: a page size out of range, a reversed range, a local time, an unknown key', async (t) => {
  const { get } = await serve(t, { STATUS_TOKEN: statusToken }, [1]);
  for (const path of [
    '/api/audit?limit=0',
    '/api/audit?limit=101',
    '/api/audit?from=2026-01-03T00:00:00Z&to=2026-01-02T00:00:00Z',
    '/api/audit?from=2026-01-02T00:00:00',
    '/api/audit?unknown=1',
    '/api/audit?limit=1&limit=2',
    '/api/audit?repository=not-a-repo',
  ]) {
    assert.equal((await get(path, bearer)).status, 400, path);
  }
});

test('a refused value is never echoed back in the error body', async (t) => {
  const { get } = await serve(t, { STATUS_TOKEN: statusToken }, [1]);
  const response = await get('/api/audit?repository=%3Cscript%3E' + statusToken, bearer);
  assert.equal(response.status, 400);
  const body = await response.text();
  assert.doesNotMatch(body, /script|synthetic-status-token/);
});

test('the export is NDJSON with an attachment name, no-store, nosniff and a continuation header', async (t) => {
  const { get } = await serve(t, { STATUS_TOKEN: statusToken }, [1, 2, 3]);
  const response = await get('/api/audit/export?limit=2', bearer);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="forgehands-audit.ndjson"');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(response.headers.get('x-next-cursor'));
  const lines = (await response.text()).trim().split('\n');
  assert.deepEqual(
    lines.map((line) => JSON.parse(line).sequence),
    [1, 2],
  );
});

test('a cursor whose events were pruned is refused with 409 instead of skipping them', () => {
  const snapshot = { events: [], gaps: [], retainedFromSequence: 1, highWaterSequence: 0 };
  const events = [1, 2, 3].map((sequence) => ({
    schemaVersion: 1,
    eventId: 'a'.repeat(64),
    sequence,
    correlationId: 'owner/repo#1',
    repository: 'owner/repo',
    issue: 1,
    actor: 'unknown',
    source: 'forgejo',
    type: 'issue',
    outcome: 'observed',
    reasonCode: 'observed',
    occurredAt: '2026-01-02T12:00:00.001Z',
  }));
  const deps = {
    config: { statusToken, statusPublic: false },
    sessions: new StatusSessions(),
    snapshot: () => snapshot,
    now: () => 0,
  };
  const request = { method: 'GET', pathname: '/api/audit', search: 'limit=1', authorization: `Bearer ${statusToken}` };
  snapshot.events = events;
  snapshot.highWaterSequence = 3;
  const first = JSON.parse(answerAudit(deps, request).body);
  const pruned = { ...snapshot, events: events.slice(2), retainedFromSequence: 3 };
  const after = answerAudit(
    { ...deps, snapshot: () => pruned },
    { ...request, search: `limit=1&cursor=${first.nextCursor}` },
  );
  assert.equal(after.status, 409);
  assert.equal(JSON.parse(after.body).error, 'cursor_expired');
});

test('replay returns the ticket as of an event, 404 for an absent event, and refuses both selectors together', async (t) => {
  const { get, jobs } = await serve(t, { STATUS_TOKEN: statusToken }, [7]);
  const [event] = jobs.auditSnapshot().events;
  const replay = await get(`/api/audit/replay?repository=owner/repo&issue=7&as_of_event=${event.eventId}`, bearer);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).kind, 'replay');
  const absent = await get(`/api/audit/replay?repository=owner/repo&issue=7&as_of_event=${'b'.repeat(64)}`, bearer);
  assert.equal(absent.status, 404);
  const both = await get(
    `/api/audit/replay?repository=owner/repo&issue=7&as_of_event=${event.eventId}&as_of=2026-01-02T00:00:00Z`,
    bearer,
  );
  assert.equal(both.status, 400);
});

test('public status carries no audit record when it is open to everybody', async (t) => {
  const { get } = await serve(t, { STATUS_PUBLIC: '1' }, [1]);
  const status = await get('/status.json');
  assert.equal(status.status, 200);
  assert.doesNotMatch(await status.text(), /eventId|sourceKey|correlationId/);
  assert.equal((await get('/api/audit')).status, 403);
});
