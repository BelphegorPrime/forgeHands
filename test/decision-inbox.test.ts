// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The decision inbox as status reads it: the query and its pages, the projection (no resolution data, no evidence text), the status
// snapshot and the gauges, and GET /api/decisions over real loopback HTTP with the status gate.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { metrics } from '#src/metrics.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { createApp } from '#src/server/app.js';
import {
  decisionGauges,
  decisionInboxSnapshot,
  decisionPage,
  humanBlockerItems,
  parseDecisionQuery,
  projectDecision,
} from '#src/server/decision-inbox.js';
import { DeliveryStore } from '#src/store/deliveries.js';
import { JobStore } from '#src/store/jobs.js';

const statusToken = 'synthetic-status-token';
const bearer = { authorization: `Bearer ${statusToken}` };
const NOW = Date.UTC(2026, 0, 10, 12);
const HEAD = 'c'.repeat(40);
const env = {
  FORGE_WEBHOOK_SECRET: 'synthetic-forge-webhook',
  ALLOWED_REPOS: 'owner/repo',
  FORGE_URL: 'http://forge.test',
  FORGE_TOKEN: 'forge-token',
  OPENHANDS_API_URL: 'http://agent.test',
  OPENHANDS_API_KEY: 'agent-token',
  HUMAN_LOGIN: 'marcel',
  LABEL_ROUTES: '{"ai:ready":{"profile":"22222222-2222-4222-8222-222222222222"}}',
};

// A valid hand-back decision request; `n` and `created` make it distinct and ordered.
function request(n, created = NOW - n * 1000, repository = 'owner/repo') {
  return {
    id: 'hb_' + String(n).padStart(4, '0'),
    kind: 'retry_handback',
    repository,
    issue: n,
    branch: 'ai/issue-' + n,
    head: HEAD,
    evidence: [{ type: 'run', id: 'owner/repo#' + n + ':ai:ready', sha: HEAD }],
    scope: 'issue:' + repository + '#' + n,
    options: [
      { id: 'retry', label: 'Retry', consequence: 'Starts once more.' },
      { id: 'defer', label: 'Defer', consequence: 'Changes nothing.' },
    ],
    recommended: 'defer',
    risk: 'medium',
    policyVersion: 'handback/1',
    reason: 'handback:blocker',
    provenance: 'run:owner/repo#' + n + ':ai:ready',
    createdAt: new Date(created).toISOString(),
    expiresAt: new Date(created + 7 * 24 * 3600 * 1000).toISOString(),
  };
}

async function ledger(t: TestContext, extra: NodeJS.ProcessEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'decision-inbox-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = loadConfig({ ...env, ...extra, DATA_FILE: join(dir, 'deliveries.json') });
  const jobs = new JobStore(join(dir, 'jobs.json'));
  await jobs.load();
  return { dir, config, jobs };
}

async function serve(t: TestContext, extra: NodeJS.ProcessEnv, records = []) {
  const { config, jobs } = await ledger(t, extra);
  for (const record of records) assert.ok((await jobs.createDecision(record, NOW)).ok);
  const quiet = { error() {}, log() {} };
  const upstream = async () => {
    throw new Error('unexpected upstream request');
  };
  const dispatcher = createDispatcher(config, jobs, upstream, quiet, () => NOW);
  const server = createApp(config, new DeliveryStore(config.dataFile), upstream, quiet, dispatcher);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address();
  const get = (path, headers = {}) => fetch(`http://127.0.0.1:${port}${path}`, { headers });
  return { get, jobs, dispatcher };
}

test('the decision query takes only its closed keys and values, each once, and defaults to the pending view', () => {
  assert.deepEqual(parseDecisionQuery(''), { ok: true, query: { view: 'pending', page: 1, limit: 25 } });
  assert.deepEqual(parseDecisionQuery('view=history&page=2&limit=100&repository=owner/repo&kind=retry_handback'), {
    ok: true,
    query: { view: 'history', page: 2, limit: 100, repository: 'owner/repo', kind: 'retry_handback' },
  });
  assert.equal(parseDecisionQuery('view=all').error, 'invalid_view');
  assert.equal(parseDecisionQuery('repository=nope').error, 'invalid_repository');
  assert.equal(parseDecisionQuery('kind=merge').error, 'invalid_kind');
  assert.equal(parseDecisionQuery('page=0').error, 'invalid_page');
  assert.equal(parseDecisionQuery('page=-1').error, 'invalid_page');
  assert.equal(parseDecisionQuery('limit=101').error, 'invalid_limit');
  assert.equal(parseDecisionQuery('limit=2.5').error, 'invalid_limit');
  assert.equal(parseDecisionQuery('limit=1&limit=2').error, 'invalid_query', 'a repeated key is refused');
  assert.equal(parseDecisionQuery('actor=marcel').error, 'invalid_query', 'an unknown key is refused');
});

test('the inbox pages are newest first with the ID as tie-break, and the total counts the whole filtered view', () => {
  const config = loadConfig(env);
  const records = [request(1, NOW - 1000), request(2, NOW - 2000), request(3, NOW - 2000), request(4, NOW - 3000)];
  const records2 = records.map((record) => ({
    ...record,
    status: 'pending',
    version: 1,
    continuation: { key: 'decision:' + record.id, state: 'none' },
  }));
  const query = (q) => parseDecisionQuery(q).query;
  const first = decisionPage({ ...config, decisionInbox: true }, records2, query('page=1&limit=2'), NOW);
  // hb_0002 and hb_0003 share a creation time: the ID decides their order, the same way on every read.
  assert.deepEqual(
    first.items.map((item) => item.id),
    ['hb_0001', 'hb_0003'],
  );
  const second = decisionPage({ ...config, decisionInbox: true }, records2, query('page=2&limit=2'), NOW);
  assert.deepEqual(
    second.items.map((item) => item.id),
    ['hb_0002', 'hb_0004'],
    'the tie-break keeps the page boundary stable',
  );
  assert.equal(first.total, 4);
  assert.equal(decisionPage(config, records2, query('page=9&limit=2'), NOW).items.length, 0);
});

test('the pending view holds open and deferred decisions, history the answered and expired ones, and an unanswered past its window is expired', () => {
  const config = { ...loadConfig(env), decisionInbox: true };
  const at = (n, status, extra = {}) => ({
    ...request(n),
    status,
    version: 2,
    continuation: { key: 'decision:' + request(n).id, state: 'none' },
    ...extra,
  });
  const records = [
    at(1, 'pending'),
    at(2, 'deferred'),
    at(3, 'resolved'),
    at(4, 'rejected'),
    at(5, 'pending', {
      createdAt: new Date(NOW - 9 * 24 * 3600 * 1000).toISOString(),
      expiresAt: new Date(NOW - 1000).toISOString(),
    }),
  ];
  const pending = decisionPage(config, records, parseDecisionQuery('').query, NOW);
  assert.deepEqual(pending.items.map((item) => item.id).sort(), ['hb_0001', 'hb_0002']);
  const history = decisionPage(config, records, parseDecisionQuery('view=history').query, NOW);
  assert.deepEqual(history.items.map((item) => [item.id, item.status]).sort(), [
    ['hb_0003', 'resolved'],
    ['hb_0004', 'rejected'],
    ['hb_0005', 'expired'],
  ]);
  const expired = history.items.find((item) => item.id === 'hb_0005');
  assert.equal(expired.resolvable, false, 'an expired decision cannot be answered');
  assert.equal(pending.items.find((item) => item.id === 'hb_0001').resolvable, true);
});

test('the projection carries no resolution reason, actor or audit nonce, and forge links only from the configured forge', () => {
  const config = { ...loadConfig(env), decisionInbox: true };
  const record = {
    ...request(7),
    status: 'resolved',
    version: 2,
    continuation: { key: 'decision:hb_0007', state: 'resumed' },
    resolution: {
      option: 'retry',
      reason: 'secret-operator-reason',
      actor: { type: 'control_token' },
      resolvedAt: new Date(NOW).toISOString(),
      audit: 'nonce-value',
    },
  };
  const item = projectDecision(config, record, NOW);
  const text = JSON.stringify(item);
  assert.doesNotMatch(text, /secret-operator-reason|nonce-value|control_token|resumed/);
  assert.equal(item.issue_url, 'http://forge.test/owner/repo/issues/7');
  assert.equal(item.pr_url, null);
  const legacy = projectDecision({ ...config, forgeAccess: null }, record, NOW);
  assert.equal(legacy.issue_url, null, 'no address without a forge');
});

test('the status snapshot is empty while the inbox is off and counts the pending decisions when it is on', () => {
  const config = loadConfig(env);
  const records = [request(1, NOW - 60000), request(2, NOW - 120000)].map((record) => ({
    ...record,
    status: 'pending',
    version: 1,
    continuation: { key: 'decision:' + record.id, state: 'none' },
  }));
  assert.deepEqual(decisionInboxSnapshot(config, records, NOW), {
    enabled: false,
    pending_count: 0,
    oldest_pending_age_seconds: 0,
    items: [],
  });
  const on = decisionInboxSnapshot({ ...config, decisionInbox: true }, records, NOW);
  assert.equal(on.enabled, true);
  assert.equal(on.pending_count, 2);
  assert.equal(on.oldest_pending_age_seconds, 120);
  assert.equal(on.items.length, 2);
});

test('GET /api/decisions needs the status token, answers 400 for a bad query and 404 while the inbox is off', async (t) => {
  const records = [request(1)];
  const on = await serve(t, { DECISION_INBOX: '1', STATUS_TOKEN: statusToken }, records);
  assert.equal((await on.get('/api/decisions')).status, 401);
  assert.equal((await on.get('/api/decisions', { authorization: 'Bearer wrong' })).status, 401);
  const page = await on.get('/api/decisions?view=pending&page=1&limit=2', bearer);
  assert.equal(page.status, 200);
  const body = await page.json();
  assert.deepEqual([body.page, body.limit, body.total], [1, 2, 1]);
  assert.equal(body.items[0].id, 'hb_0001');
  assert.equal((await on.get('/api/decisions?view=nope', bearer)).status, 400);
  const off = await serve(t, { DECISION_INBOX: '0', STATUS_TOKEN: statusToken }, records);
  assert.equal((await off.get('/api/decisions', bearer)).status, 404, 'no list endpoint while the inbox is off');
});

test('the status document and the metrics show the pending decisions, and the metrics carry no decision identifier', async (t) => {
  const records = [request(1, NOW - 3600 * 1000)];
  const on = await serve(t, { DECISION_INBOX: '1', STATUS_TOKEN: statusToken }, records);
  const status = await (await on.get('/status.json', bearer)).json();
  assert.equal(status.decision_inbox.enabled, true);
  assert.equal(status.decision_inbox.pending_count, 1);
  assert.equal(status.decision_inbox.oldest_pending_age_seconds, 3600);
  const metricsText = await (await on.get('/metrics', bearer)).text();
  assert.match(metricsText, /^forgehands_decision_inbox_pending 1$/m);
  assert.match(metricsText, /^forgehands_decision_inbox_oldest_pending_age_seconds 3600$/m);
  assert.doesNotMatch(metricsText, /decision_id|hb_0001/);
  metrics.reset();
});

// The ledger's human blockers as the inbox reads them: a stalled ticket that waits for a human (legacy hand-back) and a blocked pull request
// (native gate). A fake ledger carries only the three members the projection reads.
function blockerLedger(stalled = [], stuck = [], closed = []) {
  return {
    stalled: new Map(stalled.map((record) => [`${record.repository}#${record.issue}`.toLowerCase(), record])),
    stuck: new Map(stuck.map((record) => [`${record.repository}#pr${record.number}`.toLowerCase(), record])),
    closedTickets: () => new Set(closed),
  };
}
const stall = (issue, extra = {}) => ({
  repository: 'owner/repo',
  issue,
  run: 'run-' + issue,
  restarts: 1,
  human: true,
  at: NOW - 3600 * 1000,
  ...extra,
});
const gate = (number, extra = {}) => ({
  repository: 'owner/repo',
  issue: number,
  number: number + 100,
  sha: HEAD,
  why: 'stuck_rounds',
  blocked: true,
  eligible_at: NOW - 7200 * 1000,
  blocked_at: NOW - 1800 * 1000,
  ...extra,
});

test('a human blocker is a read-only row: no options, no window, not resolvable, with a distinct id per kind', () => {
  const config = loadConfig({ ...env, DECISION_INBOX: '1' });
  const rows = humanBlockerItems(config, blockerLedger([stall(7)], [gate(8)]), [], NOW);
  assert.deepEqual(
    rows.map((row) => [row.kind, row.id]),
    [
      ['native_gate', 'blocker:native_gate:owner/repo#pr108'],
      ['legacy_handback', 'blocker:legacy_handback:owner/repo#7'],
    ],
  );
  for (const row of rows) {
    assert.deepEqual(
      [row.status, row.options, row.resolvable, row.stale, row.expiresAt],
      ['pending', [], false, false, null],
    );
    assert.equal(row.recommendation, null);
    assert.equal(row.risk, null);
    assert.equal(row.provenance, 'ledger');
  }
  const native = rows[0];
  assert.equal(native.pr, 108);
  assert.equal(native.reason, 'stuck_rounds');
  assert.equal(native.createdAt, new Date(NOW - 1800 * 1000).toISOString());
  assert.deepEqual(native.evidence, [{ type: 'pull_request', id: '108', sha: HEAD }]);
  assert.equal(native.pr_url, 'http://forge.test/owner/repo/pulls/108');
  assert.equal(rows[1].pr, null);
  assert.equal(rows[1].reason, 'stalled_ticket');
  assert.deepEqual(rows[1].evidence, []);
  assert.equal(rows[1].issue_url, 'http://forge.test/owner/repo/issues/7');
});

test('a blocker row is shown only while the inbox is on, and never in the history view', () => {
  const on = loadConfig({ ...env, DECISION_INBOX: '1' });
  const off = loadConfig({ ...env, DECISION_INBOX: '0' });
  const ledger = blockerLedger([stall(7)], [gate(8)]);
  assert.deepEqual(humanBlockerItems(off, ledger, [], NOW), []);
  const snapshot = decisionInboxSnapshot(off, [], NOW, 25, humanBlockerItems(off, ledger, [], NOW));
  assert.deepEqual(snapshot, { enabled: false, pending_count: 0, oldest_pending_age_seconds: 0, items: [] });
  const blockers = humanBlockerItems(on, ledger, [], NOW);
  const history = decisionPage(on, [], { view: 'history', page: 1, limit: 25 }, NOW, blockers);
  assert.deepEqual([history.total, history.items], [0, []]);
});

test('blocker rows and typed decisions share one newest-first list, with the total and the filters covering both', () => {
  const config = loadConfig({ ...env, DECISION_INBOX: '1' });
  const typed = [request(1, NOW - 10 * 60000), request(2, NOW - 20 * 60000, 'other/repo')].map((record) => ({
    ...record,
    status: 'pending',
    version: 1,
    continuation: { key: 'decision:' + record.id, state: 'none' },
  }));
  const blockers = humanBlockerItems(
    config,
    blockerLedger([stall(7, { at: NOW - 60 * 60000 })], [gate(8)]),
    typed,
    NOW,
  );
  const page = decisionPage(config, typed, { view: 'pending', page: 1, limit: 2 }, NOW, blockers);
  assert.equal(page.total, 4);
  assert.deepEqual(
    page.items.map((item) => item.id),
    ['hb_0001', 'hb_0002'],
  );
  const second = decisionPage(config, typed, { view: 'pending', page: 2, limit: 2 }, NOW, blockers);
  assert.deepEqual(
    second.items.map((item) => item.id),
    ['blocker:native_gate:owner/repo#pr108', 'blocker:legacy_handback:owner/repo#7'],
  );
  const byKind = decisionPage(
    config,
    typed,
    { view: 'pending', page: 1, limit: 25, kind: 'legacy_handback' },
    NOW,
    blockers,
  );
  assert.deepEqual(
    byKind.items.map((item) => item.id),
    ['blocker:legacy_handback:owner/repo#7'],
  );
  const byRepo = decisionPage(
    config,
    typed,
    { view: 'pending', page: 1, limit: 25, repository: 'other/repo' },
    NOW,
    blockers,
  );
  assert.deepEqual(
    byRepo.items.map((item) => item.id),
    ['hb_0002'],
  );
});

test('a stalled ticket with a pending typed decision is one row, and closed tickets and unblocked gates leave no row', () => {
  const config = loadConfig({ ...env, DECISION_INBOX: '1' });
  const typed = [
    { ...request(3), status: 'pending', version: 1, continuation: { key: 'decision:hb_0003', state: 'none' } },
  ];
  const ledger = blockerLedger(
    [stall(3), stall(4), stall(5, { human: false }), stall(6)],
    [gate(9, { blocked: false }), gate(10), gate(11, { issue: 0 })],
    ['owner/repo#6'],
  );
  const rows = humanBlockerItems(config, ledger, typed, NOW);
  assert.deepEqual(
    rows.map((row) => row.id),
    ['blocker:native_gate:owner/repo#pr110', 'blocker:legacy_handback:owner/repo#4'],
  );
});

test('the status snapshot counts a blocker row as pending, and the gauges count typed decisions only', () => {
  const config = loadConfig({ ...env, DECISION_INBOX: '1' });
  const typed = [
    {
      ...request(1, NOW - 60000),
      status: 'pending',
      version: 1,
      continuation: { key: 'decision:hb_0001', state: 'none' },
    },
  ];
  const blockers = humanBlockerItems(config, blockerLedger([stall(7)], []), typed, NOW);
  const snapshot = decisionInboxSnapshot(config, typed, NOW, 25, blockers);
  assert.equal(snapshot.pending_count, 2);
  assert.equal(snapshot.oldest_pending_age_seconds, 3600);
  assert.deepEqual(
    snapshot.items.map((item) => item.id),
    ['hb_0001', 'blocker:legacy_handback:owner/repo#7'],
  );
  assert.deepEqual(decisionGauges(config, typed, NOW), { pending: 1, oldestAgeSeconds: 60 });
});

test('GET /api/decisions lists a blocker row beside the typed decisions and no id of it is a decision', async (t) => {
  const records = [request(1)];
  const on = await serve(t, { DECISION_INBOX: '1', STATUS_TOKEN: statusToken }, records);
  on.jobs.stalled.set('owner/repo#7', stall(7));
  const body = await (await on.get('/api/decisions?kind=legacy_handback', bearer)).json();
  assert.deepEqual([body.total, body.items.map((item) => item.id)], [1, ['blocker:legacy_handback:owner/repo#7']]);
  assert.equal(body.items[0].resolvable, false);
  assert.equal(on.jobs.getDecision('blocker:legacy_handback:owner/repo#7'), null);
  const status = await (await on.get('/status.json', bearer)).json();
  assert.equal(status.decision_inbox.pending_count, 2);
});
