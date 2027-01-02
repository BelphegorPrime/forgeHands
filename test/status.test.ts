// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { createApp } from '#src/server/app.js';
import { hasStatusSession, hasToken, statusSessionCookie } from '#src/server/auth.js';
import { buildStatus, humanWaitRows, renderStatus } from '#src/server/status.js';
import { DeliveryStore } from '#src/store/deliveries.js';
import { JobStore } from '#src/store/jobs.js';

const WORKER = '22222222-2222-4222-8222-222222222222';
const TOKEN = 'status-token-long-enough';
const repo = 'owner/hello';
const quiet = { error() {} };
const HOUR = 3600000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 5, 30, 12);
let dir;

const env = (extra = {}) => ({
  FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
  OPENHANDS_API_URL: 'http://openhands:8000/',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  ALLOWED_REPOS: repo + ',owner/quiet',
  LABEL_ROUTES: JSON.stringify({
    'ai:ready': { profile: WORKER, tier: 'free' },
    'ai:changes': { profile: WORKER, tier: 'free', on: 'pull_request' },
  }),
  DATA_FILE: join(dir, 'deliveries.json'),
  // The status page is closed without STATUS_TOKEN; these tests read it, so it is opened unless a test sets a token.
  ...(extra.STATUS_TOKEN ? {} : { STATUS_PUBLIC: '1' }),
  ...extra,
});
const basic = (user, password) => 'Basic ' + Buffer.from(user + ':' + password).toString('base64');

// A fixed ledger. Tickets of owner/hello, by days before NOW:
//  #1 created 5d ago, merged by ForgeHands after 2h, one round, cost 1
//  #2 created 10d ago, merged by ForgeHands after 4h, but it was blocked on the way, two rounds, one review retry, cost 2
//  #3 created 20d ago, merged by a human after 6h, cost 3
//  #4 created 3d ago, split after 1h, one error retry, cost 0.5
//  #5 created 2d ago, blocked, cost 0.25
//  #6 created 40d ago, merged: outside both windows
function ledger(withEmpty = false) {
  const jobs = new JobStore(join(dir, 'jobs.json'));
  const add = (issue, label, ago, fields = {}, repository = repo) =>
    jobs.add({
      key: repository + '#' + issue + ':' + label,
      label,
      status: 'done',
      created: NOW - ago,
      event: {
        repository: { full_name: repository },
        issue: { number: issue, title: 'Ticket ' + issue },
        ...(label === 'ai:changes' ? { pull_request: { number: 100 + issue } } : {}),
      },
      ...fields,
    });
  add(1, 'ai:ready', 5 * DAY, { cost: 1 });
  add(1, 'ai:changes', 5 * DAY - HOUR, {
    started: 1,
    merged_at: NOW - 5 * DAY + 2 * HOUR,
    merged_by: 'agent',
  });
  add(2, 'ai:ready', 10 * DAY, { cost: 2, verdict_retry: 1 });
  add(2, 'ai:changes', 10 * DAY - HOUR, {
    started: 1,
    blocked_at: NOW - 10 * DAY + HOUR,
  });
  add(2, 'ai:changes', 10 * DAY - 2 * HOUR + 1, {
    started: 1,
    merged_at: NOW - 10 * DAY + 4 * HOUR,
    merged_by: 'agent',
  });
  add(3, 'ai:ready', 20 * DAY, {
    cost: 3,
    merged_at: NOW - 20 * DAY + 6 * HOUR,
    merged_by: 'human',
  });
  add(4, 'ai:ready', 3 * DAY, {
    cost: 0.5,
    error_retry: 1,
    split_at: NOW - 3 * DAY + HOUR,
  });
  add(5, 'ai:ready', 2 * DAY, {
    cost: 0.25,
    blocked_at: NOW - 2 * DAY + HOUR,
    status: 'failed',
  });
  add(6, 'ai:ready', 40 * DAY, {
    cost: 9,
    merged_at: NOW - 40 * DAY + HOUR,
    merged_by: 'agent',
  });
  if (withEmpty) {
    const empty = { started: 1, status: 'failed', result: 'no_delivery', round_without_commit: true };
    add(1, 'ai:changes', 4 * DAY, empty);
    add(7, 'ai:changes', DAY, empty);
    add(8, 'ai:changes', 12 * DAY, empty);
    add(9, 'ai:changes', 40 * DAY, empty);
  }
  return jobs;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-status-'));
});
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

test('the summary counts a fixed ledger per repository for 7 and 30 days', () => {
  const { summary } = buildStatus({ config: loadConfig(env()), jobs: ledger(true), now: NOW });
  const week = summary[repo].last_7_days;
  assert.deepEqual(week, {
    merged: 1,
    merged_without_human: 1,
    blocked: 1,
    split: 1,
    revert_rate: { merges: 0, reverted: 0, needed_human: 0, ratio: null },
    merge_seconds: { median: 7200, p90: 7200 },
    rounds_per_merged: 1,
    rounds_without_commit: 2,
    review_retries: 0,
    error_retries: 1,
    infra_failures: 0,
    infra_by_kind: { provider: 0, clone: 0, ci: 0 },
    tokens: null,
  });
  const month = summary[repo].last_30_days;
  assert.equal(month.merged, 3);
  assert.equal(month.merged_without_human, 1); // #2 was blocked, #3 merged by a human
  assert.equal(month.blocked, 2);
  assert.equal(month.split, 1);
  assert.deepEqual(month.merge_seconds, { median: 4 * 3600, p90: 6 * 3600 });
  assert.equal(month.rounds_per_merged, 1); // (1 + 2 + 0) / 3
  assert.equal(month.rounds_without_commit, 3);
  assert.equal(month.review_retries, 1);
  assert.equal(month.error_retries, 1);
});

test('a repository without work shows zeros and no times', () => {
  const { summary } = buildStatus({ config: loadConfig(env()), jobs: ledger(), now: NOW });
  assert.deepEqual(summary['owner/quiet'].last_30_days, {
    merged: 0,
    merged_without_human: 0,
    blocked: 0,
    split: 0,
    revert_rate: { merges: 0, reverted: 0, needed_human: 0, ratio: null },
    merge_seconds: { median: null, p90: null },
    rounds_per_merged: null,
    rounds_without_commit: 0,
    review_retries: 0,
    error_retries: 0,
    infra_failures: 0,
    infra_by_kind: { provider: 0, clone: 0, ci: 0 },
    tokens: null,
  });
});

test('dashboard tickets link to issues and pull requests using safe forge URLs', () => {
  const config = loadConfig({
    ...env({ FORGE_URL: 'https://forge.example', FORGE_TOKEN: 'forge-token' }),
  });
  const jobs = new JobStore(join(dir, 'links.json'));
  jobs.add({
    key: repo + '#7:ai:ready',
    label: 'ai:ready',
    status: 'done',
    created: NOW,
    event: {
      repository: { full_name: repo },
      issue: {
        number: 7,
        title: 'Ticket 7',
        html_url: 'javascript:alert(1)',
      },
      pull_request: { number: 77, html_url: 'javascript:alert(1)' },
    },
  });

  const ticket = buildStatus({ config, jobs, now: NOW }).issues[0];
  assert.equal(ticket.issue_url, 'https://forge.example/owner/hello/issues/7');
  assert.equal(ticket.pr_url, 'https://forge.example/owner/hello/pulls/77');
});

test('dashboard status distinguishes queued and running workers', () => {
  const config = loadConfig(env());
  const jobs = new JobStore(join(dir, 'queue-status.json'));
  for (const [number, status] of [
    [7, 'queued'],
    [8, 'running'],
  ]) {
    jobs.add({
      key: repo + '#' + number + ':ai:ready',
      label: 'ai:ready',
      status,
      created: NOW,
      event: { repository: { full_name: repo }, issue: { number, title: 'Ticket ' + number } },
    });
  }

  const { issues } = buildStatus({ config, jobs, now: NOW });
  assert.equal(issues.find((issue) => issue.issue === repo + '#7')?.state, 'queued: worker');
  assert.equal(issues.find((issue) => issue.issue === repo + '#8')?.state, 'worker running');
});

test('the page refreshes itself, shows the summary and escapes titles', () => {
  const jobs = ledger();
  jobs.add({
    key: repo + '#7:ai:ready',
    label: 'ai:ready',
    status: 'queued',
    created: NOW,
    event: {
      repository: { full_name: repo },
      issue: { number: 7, title: '<script>alert(1)</script> & "x"' },
    },
  });
  const html = renderStatus(buildStatus({ config: loadConfig(env()), jobs, now: NOW }));
  assert.match(html, /<meta http-equiv="refresh" content="\d+">/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;x&quot;/);
  assert.match(html, /owner\/hello/);
  assert.match(html, /last 7 days/);
  assert.match(html, /last 30 days/);
});

test('hasToken accepts bearer and basic, nothing else', () => {
  assert.equal(hasToken('Bearer ' + TOKEN, TOKEN), true);
  assert.equal(hasToken('bearer ' + TOKEN, TOKEN), true);
  assert.equal(hasToken(basic('anyone', TOKEN), TOKEN), true);
  assert.equal(hasToken(basic('', TOKEN), TOKEN), true);
  assert.equal(hasToken('Bearer wrong', TOKEN), false);
  assert.equal(hasToken('Bearer ' + TOKEN + 'x', TOKEN), false);
  assert.equal(hasToken(basic('user', 'wrong'), TOKEN), false);
  assert.equal(hasToken(basic(TOKEN, ''), TOKEN), false); // the token is the password, not the user
  assert.equal(hasToken('Bearer ', TOKEN), false);
  assert.equal(hasToken(TOKEN, TOKEN), false);
  assert.equal(hasToken(undefined, TOKEN), false);
});

test('STATUS_TOKEN must be long enough', () => {
  assert.throws(() => loadConfig(env({ STATUS_TOKEN: 'short' })), /STATUS_TOKEN/);
  assert.equal(loadConfig(env()).statusToken, null);
});

test('status publishes unchanged-head counts in JSON and the summary table', async () => {
  const { base, close } = await serve(undefined, true);
  try {
    const json = await (await fetch(base + '/status.json')).json();
    assert.equal(json.summary[repo].last_7_days.rounds_without_commit, 2);
    const html = await (await fetch(base + '/status')).text();
    assert.match(html, /<th>Rounds per merged<\/th><th>Rounds without commit<\/th>/);
    assert.match(html, /<td>1<\/td><td>2<\/td><td>0 \/ 1<\/td>/);
  } finally {
    await close();
  }
});

async function serve(extra, withEmpty = false) {
  const config = loadConfig(env(extra));
  const jobs = ledger(withEmpty);
  const dispatcher = createDispatcher(
    config,
    jobs,
    async () => ({ ok: true, status: 200, json: async () => ({}) }),
    quiet,
    () => NOW,
  );
  const server = createApp(config, new DeliveryStore(config.dataFile), fetch, quiet, dispatcher);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  return { base, jobs, close: () => new Promise((resolve) => server.close(resolve)) };
}

function upgradeStatus(base, cookie = '', origin = base) {
  const target = new URL(base);
  const socket = connect(Number(target.port), target.hostname);
  return new Promise((resolve, reject) => {
    let response = Buffer.alloc(0);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('WebSocket handshake timed out'));
    }, 2000);
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once('connect', () =>
      socket.write(
        'GET /dashboard/ws HTTP/1.1\r\nHost: ' +
          target.host +
          '\r\nOrigin: ' +
          origin +
          '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n' +
          (cookie ? 'Cookie: ' + cookie + '\r\n' : '') +
          '\r\n',
      ),
    );
    socket.on('data', (chunk) => {
      response = Buffer.concat([response, chunk]);
      const end = response.indexOf('\r\n\r\n');
      if (end < 0) return;
      clearTimeout(timer);
      const status = response.subarray(0, end).toString('utf8').split('\r\n')[0];
      socket.destroy();
      resolve(status);
    });
  });
}

// The first line of the answer to a WebSocket upgrade of /dashboard/ws, from the same origin.
async function upgradeAnswer(base) {
  const { request } = await import('node:http');
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({
      host: url.hostname,
      port: url.port,
      path: '/dashboard/ws',
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': Buffer.alloc(16, 1).toString('base64'),
        origin: base,
      },
    });
    req.on('upgrade', (response) => {
      resolve('HTTP/1.1 ' + response.statusCode);
      response.socket?.destroy();
    });
    req.on('response', (response) => {
      resolve('HTTP/1.1 ' + response.statusCode);
      response.resume();
    });
    req.on('error', reject);
    req.end();
  });
}

// The first text frame of an authorized /dashboard/ws upgrade, opened with the session cookie of a real login.
function webSocketSnapshot(base, cookie) {
  const target = new URL(base);
  const socket = connect(Number(target.port), target.hostname);
  return new Promise((resolve, reject) => {
    let response = Buffer.alloc(0);
    let upgraded = false;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('WebSocket snapshot timed out'));
    }, 2000);
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once('connect', () =>
      socket.write(
        'GET /dashboard/ws HTTP/1.1\r\nHost: ' +
          target.host +
          '\r\nOrigin: ' +
          base +
          '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n' +
          'Cookie: ' +
          cookie +
          '\r\n\r\n',
      ),
    );
    socket.on('data', (chunk) => {
      response = Buffer.concat([response, chunk]);
      if (!upgraded) {
        const end = response.indexOf('\r\n\r\n');
        if (end < 0) return;
        const status = response.subarray(0, end).toString('utf8').split('\r\n')[0];
        if (!status.startsWith('HTTP/1.1 101')) {
          clearTimeout(timer);
          socket.destroy();
          reject(new Error(status));
          return;
        }
        response = response.subarray(end + 4);
        upgraded = true;
      }
      if (response.length < 2) return;
      let length = response[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (response.length < 4) return;
        length = response.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (response.length < 10) return;
        length = Number(response.readBigUInt64BE(2));
        offset = 10;
      }
      if (response.length < offset + length) return;
      clearTimeout(timer);
      socket.destroy();
      resolve(JSON.parse(response.subarray(offset, offset + length).toString('utf8')));
    });
  });
}

test('without STATUS_TOKEN the status page and the metrics are closed, and STATUS_PUBLIC=1 opens them', async () => {
  const closed = await serve({ STATUS_PUBLIC: '0' });
  try {
    for (const path of ['/status', '/status.json', '/metrics']) {
      const response = await fetch(closed.base + path);
      assert.equal(response.status, 401, path + ' is closed');
      const body = await response.json();
      assert.equal(body.error, 'status_closed');
      assert.match(body.message, /Set STATUS_TOKEN .* or STATUS_PUBLIC=1/);
      assert.equal(response.headers.get('www-authenticate'), null, 'no login prompt: there is no token to log in with');
    }
    assert.equal((await fetch(closed.base + '/healthz')).status, 200, 'the health check stays open');
    assert.equal((await fetch(closed.base + '/')).status, 401, 'the dashboard is closed too');
    assert.match(await upgradeAnswer(closed.base), /^HTTP\/1\.1 401/, 'and so is its WebSocket');
  } finally {
    await closed.close();
  }
  const open = await serve({ STATUS_PUBLIC: '1' });
  try {
    assert.equal((await fetch(open.base + '/status')).status, 200);
    const body = await (await fetch(open.base + '/status.json')).json();
    assert.ok(body.summary[repo]);
  } finally {
    await open.close();
  }
});

test('STATUS_PUBLIC is 0 or 1, and it cannot be set together with STATUS_TOKEN', () => {
  assert.equal(loadConfig(env({ STATUS_PUBLIC: '0' })).statusPublic, false);
  assert.equal(loadConfig(env({ STATUS_PUBLIC: '1' })).statusPublic, true);
  assert.throws(() => loadConfig(env({ STATUS_PUBLIC: 'yes' })), /STATUS_PUBLIC must be 0 or 1/);
  assert.throws(
    () => loadConfig(env({ STATUS_PUBLIC: '1', STATUS_TOKEN: 'x'.repeat(20) })),
    /set one of them, not both/,
  );
});

test('with STATUS_TOKEN the status needs the token, healthz does not', async () => {
  const { base, close } = await serve({ STATUS_TOKEN: TOKEN });
  try {
    for (const path of ['/status', '/status.json']) {
      const refused = await fetch(base + path);
      assert.equal(refused.status, 401);
      assert.match(refused.headers.get('www-authenticate'), /^Basic realm=/);
      assert.equal(
        (
          await fetch(base + path, {
            headers: { authorization: 'Bearer wrong' },
          })
        ).status,
        401,
      );
      assert.equal(
        (
          await fetch(base + path, {
            headers: { authorization: basic('u', 'wrong') },
          })
        ).status,
        401,
      );
      assert.equal(
        (
          await fetch(base + path, {
            headers: { authorization: 'Bearer ' + TOKEN },
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await fetch(base + path, {
            headers: { authorization: basic('browser', TOKEN) },
          })
        ).status,
        200,
      );
    }
    const refused = await (await fetch(base + '/status.json')).text();
    assert.doesNotMatch(refused, /Ticket|owner\/hello/);
    assert.equal((await fetch(base + '/healthz')).status, 200);
  } finally {
    await close();
  }
});

test('status.json and metrics expose the attempt analytics through the real server with auth', async () => {
  const { base, jobs, close } = await serve({ STATUS_TOKEN: TOKEN, ATTEMPT_PUBLIC_MODELS: 'public-model' });
  try {
    jobs.recordAttempt({
      schemaVersion: 1,
      jobKey: repo + '#1:ai:ready:1',
      conversationId: 'conv-status-secret',
      repository: repo,
      issue: 1,
      pullRequest: null,
      route: 'ai:ready',
      profile: WORKER,
      tier: 'free',
      workflowKind: 'issue',
      workflowStage: 'work',
      round: 0,
      retry: 0,
      queuedAt: NOW - 20_000,
      startedAt: NOW - 15_000,
      finishedAt: NOW - 5_000,
      terminalReason: 'finished',
      infrastructureKind: null,
      requestedModel: 'public-model',
      actualModel: 'sk-synthetic-model-token',
      actualProvider: 'provider-secret',
      tokens: { prompt: 1, completion: 1, cache_read: 0, cache_write: 0, reasoning: 0 },
      costAmount: 0.5,
      costCurrency: 'USD',
      reviewVerdict: 'approved',
    });

    assert.equal((await fetch(base + '/status.json')).status, 401);
    assert.equal((await fetch(base + '/status.json', { headers: { authorization: 'Bearer wrong' } })).status, 401);
    const authorized = { authorization: 'Bearer ' + TOKEN };
    const response = await fetch(base + '/status.json', { headers: authorized });
    assert.equal(response.status, 200);
    const body = await response.json();
    const analytics = body.attempt_analytics;
    assert.equal(analytics.window_days, 30);
    assert.equal(analytics.samples, 1);
    assert.deepEqual(
      analytics.dimensions.kind.map((entry) => entry.value),
      ['issue'],
    );
    assert.equal(analytics.dimensions.kind[0].wall.median, 10);
    assert.equal(analytics.dimensions.kind[0].success.rate, 1);
    assert.deepEqual(analytics.dimensions.kind[0].cost, { samples: 1, coverage: 1 });
    assert.doesNotMatch(JSON.stringify(analytics), /currenc|USD|0\.5/, 'the amount is counted, not published');
    // The legacy status fields stay additive and unchanged.
    assert.ok(body.summary[repo]);
    // Model values are the bounded dimensions; no conversation identifier reaches the published analytics.
    assert.equal(analytics.dimensions.requested_model[0].value, 'public-model');
    assert.equal(analytics.dimensions.actual_model[0].value, 'unknown');
    assert.ok(!JSON.stringify(analytics).includes('sk-synthetic-model-token'));
    assert.ok(!JSON.stringify(analytics).includes('conv-status-secret'), 'no conversation identifier');

    const metrics = await (await fetch(base + '/metrics', { headers: authorized })).text();
    assert.match(metrics, /forgehands_attempt_samples\{kind="issue"\} 1/);
    assert.match(metrics, /forgehands_attempt_success_ratio\{kind="issue"\} 1/);
    assert.match(metrics, /forgehands_attempt_known_cost_ratio\{kind="issue"\} 1/);
    assert.match(metrics, /forgehands_attempt_wall_seconds\{kind="issue",quantile="0.5"\} 10/);
    assert.match(metrics, /forgehands_attempt_wall_seconds\{kind="issue",quantile="0.95"\} 10/);
    assert.match(metrics, /# TYPE forgehands_jobs gauge/);
    assert.equal((await fetch(base + '/metrics')).status, 401);
    assert.equal((await fetch(base + '/metrics', { headers: { authorization: 'Bearer wrong' } })).status, 401);
  } finally {
    await close();
  }
});

// Raw request: fetch would resolve "/assets/.." to "/" before the server sees it.
function rawGet(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path, method: 'GET' }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
    });
    request.on('error', reject);
    request.end();
  });
}

test('dashboard answers 404 for dot-only asset paths and reads nothing outside the asset folder', async () => {
  const { base, close } = await serve();
  const port = Number(new URL(base).port);
  try {
    assert.match((await rawGet(port, '/')).body, /ForgeHands Operations/);
    for (const path of ['/assets/..', '/assets/.', '/assets/...']) {
      const response = await rawGet(port, path);
      assert.equal(response.status, 404, path);
      assert.deepEqual(JSON.parse(response.body), { error: 'not_found' }, path);
    }
  } finally {
    await close();
  }
});

test('dashboard API returns status and websocket sends a live snapshot', async () => {
  const { base, close } = await serve();
  try {
    const response = await fetch(base + '/api/dashboard');
    assert.equal(response.status, 200);
    assert.ok((await response.json()).summary[repo]);
    const socket = new WebSocket(base.replace(/^http/, 'ws') + '/dashboard/ws');
    const snapshot = await new Promise((resolve, reject) => {
      socket.addEventListener('message', (event) => resolve(JSON.parse(String(event.data))), { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    assert.ok(snapshot.summary[repo]);
    await new Promise((resolve) => {
      socket.addEventListener('close', resolve, { once: true });
      socket.close();
    });
  } finally {
    await close();
  }
});

test('authenticated HTTP and WebSocket rank open issues by tokens and publish no total of cost', async () => {
  const config = loadConfig(
    env({ STATUS_TOKEN: TOKEN, FORGE_URL: 'https://forge.example', FORGE_TOKEN: 'forge-token' }),
  );
  const jobs = new JobStore(join(dir, 'token-ranking.json'));
  const add = (issue, fields = {}) =>
    jobs.add({
      key: repo + '#' + issue + ':ai:ready',
      label: 'ai:ready',
      status: 'done',
      created: NOW - HOUR,
      event: { repository: { full_name: repo }, issue: { number: issue, title: 'Ticket ' + issue } },
      ...fields,
    });
  // The costs are in the opposite order of the tokens.
  add(12, { tokens: { prompt: 10, completion: 2 }, cost: 7.5 });
  add(13, { tokens: { prompt: 90, reasoning: 5 }, cost: 4.123456 });
  add(14, { tokens: { prompt: 999 }, cost: 99 });
  jobs.markClosed(repo + '#14');
  add(15, { cost: 50 });
  const dispatcher = createDispatcher(
    config,
    jobs,
    async () => ({ ok: true, status: 200, json: async () => ({}) }),
    quiet,
    () => NOW,
  );
  const server = createApp(config, new DeliveryStore(config.dataFile), fetch, quiet, dispatcher);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const expected = [
    { issue: repo + '#13', issue_url: 'https://forge.example/owner/hello/issues/13', title: 'Ticket 13', tokens: 95 },
    { issue: repo + '#12', issue_url: 'https://forge.example/owner/hello/issues/12', title: 'Ticket 12', tokens: 12 },
  ];
  const check = (snapshot) => {
    assert.deepEqual(snapshot.most_expensive_open_issues, expected);
    assert.deepEqual(
      snapshot.expensive,
      expected.map((row) => ({ ...row, rounds: 0, runs: 1 })),
    );
    const { runs, ...totals } = snapshot.issues.find((row) => row.issue === repo + '#13');
    assert.equal(runs[0].cost, 4.123456, 'the run keeps its exact amount');
    assert.doesNotMatch(JSON.stringify([totals, snapshot.summary]), /cost/, 'no total has an amount');
  };
  try {
    assert.equal((await fetch(base + '/status.json')).status, 401);
    assert.equal((await fetch(base + '/api/dashboard')).status, 401);
    assert.equal(await upgradeStatus(base), 'HTTP/1.1 401 Unauthorized');
    const authorized = { authorization: 'Bearer ' + TOKEN };
    const json = await (await fetch(base + '/status.json', { headers: authorized })).json();
    const dashboard = await (await fetch(base + '/api/dashboard', { headers: authorized })).json();
    check(json);
    check(dashboard);
    const cookie = (await fetch(base + '/status.json', { headers: authorized })).headers
      .get('set-cookie')
      .split(';')[0];
    check(await webSocketSnapshot(base, cookie));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('root serves the built dashboard and its Vite assets', async () => {
  const { base, close } = await serve();
  try {
    const response = await fetch(base + '/');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    const html = await response.text();
    assert.match(html, /ForgeHands Operations/);
    const script = /src="([^"]+\.js)"/.exec(html)?.[1];
    assert.ok(script);
    const asset = await fetch(base + script);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), /javascript/);
    assert.match(await asset.text(), /Agent activity/);
  } finally {
    await close();
  }
});

test('dashboard session cookies protect its API and WebSocket without exposing the status token', async () => {
  const { base, close } = await serve({ STATUS_TOKEN: TOKEN });
  try {
    assert.equal((await fetch(base + '/')).status, 401);
    assert.equal(await upgradeStatus(base), 'HTTP/1.1 401 Unauthorized');
    assert.equal(await upgradeStatus(base, '', 'http://attacker.example'), 'HTTP/1.1 403 Forbidden');
    const page = await fetch(base + '/', {
      headers: { authorization: basic('browser', TOKEN) },
    });
    assert.equal(page.status, 200);
    const setCookie = page.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.doesNotMatch(setCookie, new RegExp(TOKEN));
    const cookie = setCookie.split(';')[0];
    assert.equal((await fetch(base + '/api/dashboard', { headers: { cookie } })).status, 200);
    assert.equal(await upgradeStatus(base, cookie), 'HTTP/1.1 101 Switching Protocols');
  } finally {
    await close();
  }
});

test('dashboard session cookies expire and reject tampering', () => {
  const generation = 'G'.repeat(22);
  const cookie = statusSessionCookie(TOKEN, generation, NOW);
  assert.equal(hasStatusSession(cookie, TOKEN, generation, NOW + 1000), true);
  assert.equal(hasStatusSession(cookie, TOKEN, generation, NOW + 9 * HOUR), false);
  assert.equal(hasStatusSession(cookie.replace(/[A-Za-z0-9_-](?=;)/, 'x'), TOKEN, generation, NOW), false);
  assert.equal(hasStatusSession(cookie, 'another-long-status-token', generation, NOW), false);
  assert.equal(hasStatusSession(cookie, TOKEN, 'H'.repeat(22), NOW), false);
});

test('the status session cookie is Secure only from STATUS_COOKIE_SECURE, never from a forwarded proto header', async () => {
  const authorized = { authorization: 'Bearer ' + TOKEN };
  const plain = await serve({ STATUS_TOKEN: TOKEN });
  try {
    const forged = await fetch(plain.base + '/status.json', {
      headers: { ...authorized, 'x-forwarded-proto': 'https' },
    });
    assert.equal(forged.status, 200);
    assert.doesNotMatch(forged.headers.get('set-cookie'), /; Secure/, 'a client header does not set Secure');
  } finally {
    await plain.close();
  }
  const proxied = await serve({ STATUS_TOKEN: TOKEN, STATUS_COOKIE_SECURE: '1' });
  try {
    const response = await fetch(proxied.base + '/status.json', { headers: authorized });
    assert.match(response.headers.get('set-cookie'), /; Secure$/, 'the setting marks the cookie Secure');
  } finally {
    await proxied.close();
  }
});

test('dry-run jobs stay out of the summary, a bot pull request counts as a ticket', () => {
  const config = loadConfig(env());
  const jobs = ledger();
  const before = buildStatus({ config, jobs, now: NOW }).summary[repo].last_7_days;
  jobs.add({
    key: repo + '#8:ai:ready',
    label: 'ai:ready',
    status: 'dry',
    created: NOW - HOUR,
    cost: 50,
    merged_at: NOW,
    merged_by: 'agent',
    event: {
      repository: { full_name: repo },
      issue: { number: 8, title: 'dry' },
    },
  });
  assert.deepEqual(buildStatus({ config, jobs, now: NOW }).summary[repo].last_7_days, before);
  jobs.add({
    key: repo + '!pr9:ai:ready',
    label: 'ai:ready',
    status: 'done',
    created: NOW - 3 * HOUR,
    cost: 0.5,
    event: {
      repository: { full_name: repo },
      issue: { number: 9, title: 'bump' },
      pull_request: { number: 9 },
    },
  });
  assert.equal(
    jobs.noteTicket(repo + '!pr9', {
      merged_at: NOW - HOUR,
      merged_by: 'agent',
    }),
    true,
  );
  const week = buildStatus({ config, jobs, now: NOW }).summary[repo].last_7_days;
  assert.deepEqual([week.merged, week.merged_without_human], [2, 2]);
});

test('status rows show the stored base branch of a run, the default branch for an older job, and nothing when neither is known', async () => {
  const config = loadConfig(env());
  const file = join(dir, 'base-branch-status.json');
  const jobs = new JobStore(file, quiet);
  const event = (number, repository) => ({ repository, issue: { number, title: 'Ticket ' + number } });
  jobs.add({
    key: repo + '#1:ai:ready',
    label: 'ai:ready',
    status: 'queued',
    created: NOW - HOUR,
    base_branch: 'release/1.0',
    event: event(1, { full_name: repo, default_branch: 'master' }),
  });
  jobs.add({
    key: repo + '#2:ai:ready',
    label: 'ai:ready',
    status: 'done',
    created: NOW - 2 * HOUR,
    event: event(2, { full_name: repo, default_branch: 'master' }),
  });
  jobs.add({
    key: repo + '#3:ai:ready',
    label: 'ai:ready',
    status: 'done',
    created: NOW - 3 * HOUR,
    event: event(3, { full_name: repo }),
  });
  await jobs.persist(NOW);
  await jobs.writes;
  const reloaded = new JobStore(file, quiet);
  await reloaded.load();
  const runOf = (issues, number) => issues.find((row) => row.title === 'Ticket ' + number).runs[0];
  const { issues } = buildStatus({ config, jobs: reloaded, now: NOW });
  assert.equal(runOf(issues, 1).base_branch, 'release/1.0', 'the stored base survives a reload');
  assert.equal(runOf(issues, 2).base_branch, 'master', 'an older job falls back to the event default branch');
  assert.equal('base_branch' in runOf(issues, 3), false, 'no base is shown when neither the job nor the event has one');
});

test('status rows never show the default branch for a pull request run without a stored base, keep it for a ticket run, and show a stored base for both', () => {
  const config = loadConfig(env());
  const jobs = ledger();
  const repository = { full_name: repo, default_branch: 'master' };
  jobs.add({
    key: repo + '!pr9:ai:ready',
    label: 'ai:ready',
    status: 'done',
    created: NOW - HOUR,
    event: {
      repository,
      pull_request: { number: 9, title: 'Fix on release' },
      issue: { number: 9, title: 'Fix on release' },
    },
  });
  jobs.add({
    key: repo + '!pr10:ai:ready',
    label: 'ai:ready',
    status: 'done',
    created: NOW - HOUR,
    base_branch: 'release/1.0',
    event: {
      repository,
      pull_request: { number: 10, title: 'Stored base' },
      issue: { number: 10, title: 'Stored base' },
    },
  });
  jobs.add({
    key: repo + '#11:ai:ready',
    label: 'ai:ready',
    status: 'done',
    created: NOW - HOUR,
    event: { repository, issue: { number: 11, title: 'Ticket' } },
  });
  const { issues } = buildStatus({ config, jobs, now: NOW });
  const runFor = (key) => issues.find((row) => row.issue === key).runs[0];
  assert.equal(
    'base_branch' in runFor(repo + '!pr9'),
    false,
    'a pull request run on release/1.0 without stored base shows no base',
  );
  assert.equal(runFor(repo + '!pr10').base_branch, 'release/1.0', 'a stored base is shown for a pull request run');
  assert.equal(
    runFor(repo + '#11').base_branch,
    'master',
    'a ticket run without stored base keeps the default-branch fallback',
  );
});

test('ForgeHands notes merges, blocks and splits on the ticket; a human merge does not overwrite its own', () => {
  const config = loadConfig(env());
  const jobs = ledger();
  const dispatcher = createDispatcher(
    config,
    jobs,
    async () => ({ ok: true, status: 200, json: async () => ({}) }),
    quiet,
    () => NOW,
  );
  dispatcher.merger.note(repo + '#5', 'merged');
  const five = jobs
    .list()
    .filter((job) => job.key.startsWith(repo + '#5:'))
    .at(-1);
  assert.deepEqual([five.merged_at, five.merged_by, five.blocked_at], [NOW, 'agent', NOW - 2 * DAY + HOUR]);
  dispatcher.noteTicket(repo + '#5', { merged_at: 1, merged_by: 'human' });
  assert.equal(five.merged_by, 'agent');
  assert.equal(jobs.noteTicket(repo + '#99', { split_at: NOW }), false);
  const week = buildStatus({ config, jobs, now: NOW }).summary[repo].last_7_days;
  assert.deepEqual([week.merged, week.merged_without_human], [2, 1]); // #5 was blocked on the way
});

test('status.json gives the forge addresses of tickets, pull requests and the numbers in state lines (Forgejo and GitLab)', () => {
  const forgejo = loadConfig(env({ FORGE_URL: 'https://forge.example/', FORGE_TOKEN: 'forge-token' }));
  const gitlab = loadConfig(env({ FORGE: 'gitlab', FORGE_URL: 'https://gitlab.example/', FORGE_TOKEN: 'glpat-token' }));
  const jobs = new JobStore(join(dir, 'addresses.json'));
  jobs.add({
    key: repo + '#7:ai:ready',
    label: 'ai:ready',
    status: 'waiting',
    waiting_for: [54, 55],
    waiting_for_local: [54, 55],
    created: NOW,
    event: { repository: { full_name: repo }, issue: { number: 7, title: 'Ticket 7' } },
  });
  jobs.add({
    key: repo + '#8:ai:ready',
    label: 'ai:ready',
    status: 'done',
    delivered_on: 8,
    created: NOW,
    event: { repository: { full_name: repo }, issue: { number: 8, title: 'Ticket 8' }, pull_request: { number: 80 } },
  });
  jobs.stuck.set(repo + '#pr80', {
    repository: repo,
    issue: 8,
    number: 80,
    sha: 'a'.repeat(40),
    why: 'stuck_verdict',
    blocked: true,
    eligible_at: NOW - HOUR,
    blocked_at: NOW - HOUR,
  });

  for (const [config, base, issues, pulls] of [
    [forgejo, 'https://forge.example/owner/hello', '/issues/', '/pulls/'],
    [gitlab, 'https://gitlab.example/owner/hello', '/-/issues/', '/-/merge_requests/'],
  ]) {
    const status = buildStatus({
      config,
      jobs,
      now: NOW,
      waiting: [{ repository: repo, issue: 7, pr: 70, since: NOW - HOUR, reason: 'label' }],
    });
    const ticket = status.issues.find((row) => row.issue === repo + '#7');
    assert.equal(ticket.state, 'waiting for #54, #55');
    assert.deepEqual(ticket.state_links, { 54: base + issues + '54', 55: base + issues + '55' });
    assert.equal(ticket.issue_url, base + issues + '7');
    assert.equal(ticket.pr_url, null);

    const waiting = status.waiting_for_human[0];
    assert.equal(waiting.issue_url, base + issues + '7');
    assert.equal(waiting.pr_url, base + pulls + '70');
    assert.deepEqual(waiting.reason_links, {});

    const stuck = status.factory.stuck_pull_requests.list[0];
    assert.deepEqual([stuck.issue_url, stuck.pr_url], [base + issues + '8', base + pulls + '80']);
    assert.equal(status.factory.merge_decisions.open.length, 0);
  }
});

test('without a forge the status gives no addresses, and a state keeps its plain numbers', () => {
  const jobs = new JobStore(join(dir, 'no-forge.json'));
  jobs.add({
    key: repo + '#7:ai:ready',
    label: 'ai:ready',
    status: 'waiting',
    waiting_for: [54],
    waiting_for_local: [54],
    created: NOW,
    event: { repository: { full_name: repo }, issue: { number: 7, title: 'Ticket 7' } },
  });
  const status = buildStatus({
    config: loadConfig(env()),
    jobs,
    now: NOW,
    waiting: [
      { repository: repo, issue: 7, pr: 70, since: NOW - HOUR, reason: 'epic stays open after its review: #9 open' },
    ],
  });
  const ticket = status.issues[0];
  assert.equal(ticket.state, 'waiting for #54');
  assert.equal(ticket.issue_url, null);
  assert.deepEqual(ticket.state_links, {});
  assert.equal(status.waiting_for_human[0].pr_url, null);
  assert.equal(status.waiting_for_human[0].issue_url, null);
});

test('the server-rendered status links every issue and pull request number, state strings included', () => {
  const config = loadConfig(env({ FORGE_URL: 'https://forge.example/', FORGE_TOKEN: 'forge-token' }));
  const jobs = new JobStore(join(dir, 'html-links.json'));
  jobs.add({
    key: repo + '#7:ai:ready',
    label: 'ai:ready',
    status: 'waiting',
    waiting_for: [54, 55],
    waiting_for_local: [54, 55],
    created: NOW,
    event: { repository: { full_name: repo }, issue: { number: 7, title: 'Ticket 7' } },
  });
  jobs.add({
    key: repo + '#8:ai:ready',
    label: 'ai:ready',
    status: 'done',
    created: NOW,
    event: { repository: { full_name: repo }, issue: { number: 8, title: 'Ticket 8' }, pull_request: { number: 80 } },
  });
  const html = renderStatus(
    buildStatus({
      config,
      jobs,
      now: NOW,
      waiting: [{ repository: repo, issue: 7, pr: 70, since: NOW - HOUR, reason: 'label' }],
    }),
  );
  const link = (url, text) => '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + text + '</a>';
  assert.ok(html.includes(link('https://forge.example/owner/hello/issues/7', 'owner/hello#7')), 'ticket link');
  assert.ok(html.includes(link('https://forge.example/owner/hello/pulls/80', '#80')), 'pull request link');
  assert.ok(
    html.includes(
      link('https://forge.example/owner/hello/issues/54', '#54') +
        ', ' +
        link('https://forge.example/owner/hello/issues/55', '#55'),
    ),
    'numbers in the state line',
  );
  assert.ok(html.includes(link('https://forge.example/owner/hello/pulls/70', '#70')), 'waiting pull request link');
  assert.ok(html.includes(link('https://forge.example/owner/hello/issues/7', 'issue #7')), 'waiting issue link');
});

test('the server-rendered status shows no links without a forge', () => {
  const jobs = new JobStore(join(dir, 'html-no-forge.json'));
  jobs.add({
    key: repo + '#7:ai:ready',
    label: 'ai:ready',
    status: 'waiting',
    waiting_for: [54],
    waiting_for_local: [54],
    created: NOW,
    event: { repository: { full_name: repo }, issue: { number: 7, title: 'Ticket 7' } },
  });
  const html = renderStatus(buildStatus({ config: loadConfig(env()), jobs, now: NOW }));
  assert.doesNotMatch(html, /<a href="https?:/);
  assert.match(html, /waiting for #54/);
});

test('the operator tickets reach status.json with their forge addresses', () => {
  const config = loadConfig(env({ FORGE_URL: 'https://forge.example/', FORGE_TOKEN: 'forge-token' }));
  const jobs = new JobStore(join(dir, 'operator.json'));
  jobs.operatorTickets.set(repo + '#7', {
    repository: repo,
    issue: 7,
    title: 'Set up the Postgres backup',
    at: NOW - HOUR,
  });
  const list = buildStatus({ config, jobs, now: NOW }).factory.operator_tickets.list;
  assert.deepEqual(list, [
    {
      issue: repo + '#7',
      issue_url: 'https://forge.example/owner/hello/issues/7',
      title: 'Set up the Postgres backup',
      since: new Date(NOW - HOUR).toISOString(),
    },
  ]);
});

test('humanWaitRows matches buildStatus waiting_for_human', () => {
  const config = loadConfig(env({ FORGE_URL: 'https://forge.example/', FORGE_TOKEN: 'forge-token' }));
  const jobs = new JobStore(join(dir, 'x.json'));
  jobs.stalled.set(repo + '#2', {
    repository: repo,
    issue: 2,
    run: 'run-b',
    restarts: 1,
    human: true,
    at: NOW - 3 * HOUR,
  });
  jobs.epicGaps.set(repo + '#9', {
    repository: repo,
    issue: 9,
    sha: null,
    at: NOW - DAY,
    replans: 1,
    human: true,
    reason: 'The criteria of sub-issue 4 are missing',
  });
  const waiting = [
    { repository: repo, issue: 3, pr: null, since: NOW - 2 * HOUR, reason: 'reminder', title: 'Ticket 3' },
    { repository: repo, issue: 4, pr: 40, since: NOW - HOUR, reason: 'operator' },
  ];

  const rows = humanWaitRows(config, jobs, waiting);
  assert.deepEqual(rows, buildStatus({ config, jobs, now: NOW, waiting }).waiting_for_human);
  assert.equal(rows.length, 4);
  assert.deepEqual(
    rows.map((row) => row.issue),
    [3, 4, 2, 9],
  );
});

test('status and metrics follow independent control scopes as the last active run finishes', async (t) => {
  const control = 'separate-control-secret';
  const { base, jobs, close } = await serve({ STATUS_TOKEN: TOKEN, CONTROL_TOKEN: control });
  t.after(close);
  const get = (path, token = TOKEN) => fetch(base + path, { headers: { authorization: 'Bearer ' + token } });
  for (const path of ['/status', '/status.json', '/metrics']) assert.equal((await get(path, control)).status, 401);
  const run = jobs.add({
    key: repo + '#42:ai:ready',
    label: 'ai:ready',
    status: 'running',
    created: NOW,
    event: { repository: { full_name: repo }, issue: { number: 42, title: 'Active' } },
  });
  for (const [action, scope] of [
    ['pause', { route: 'ai:ready' }],
    ['drain', { repository: repo }],
  ]) {
    const response = await fetch(base + '/api/control/' + action, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + control, 'content-type': 'application/json' },
      body: JSON.stringify({ ...scope, reason: '<maintenance>' }),
    });
    assert.equal(response.status, 200);
  }
  for (const [state, value] of [
    ['draining', 1],
    ['drained', 2],
  ]) {
    const snapshot = (await (await get('/status.json')).json()).control;
    const controlApi = await (await get('/api/control', control)).json();
    assert.deepEqual(snapshot.scopes, controlApi.scopes);
    assert.deepEqual(snapshot.runtime_limits, controlApi.runtime_limits);
    assert.deepEqual(snapshot.limits.effective, snapshot.limits.configured);
    assert.equal(snapshot.limits.expires_at, null);
    assert.equal(snapshot.scopes[1].state, state);
    assert.equal(snapshot.scopes[1].active_runs, value === 1 ? 1 : 0);
    const html = await (await get('/status')).text();
    assert.ok(html.includes('<td>' + state + '</td>'));
    assert.match(html, /&lt;maintenance&gt;/);
    assert.doesNotMatch(html, /<maintenance>/);
    const metrics = await (await get('/metrics')).text();
    assert.deepEqual(
      metrics.split('\n').filter((line) => line.startsWith('forgehands_control_state{')),
      [
        'forgehands_control_state{scope="global"} 0',
        'forgehands_control_state{scope="repository:owner/hello"} ' + value,
        'forgehands_control_state{scope="route:ai:ready"} 3',
      ],
    );
    assert.doesNotMatch(metrics, /maintenance|CONTROL_TOKEN/);
    for (const secret of [TOKEN, control]) assert.ok(!(html + metrics + JSON.stringify(snapshot)).includes(secret));
    run.status = 'done';
  }
});

test('authenticated read-only inbox scan exposes exact question age and clears it after an operator reply', async () => {
  const config = loadConfig(
    env({
      FORGE_URL: 'https://forge.example/',
      FORGE_TOKEN: 'forge-token',
      HUMAN_LOGIN: 'marcel',
      STATUS_TOKEN: TOKEN,
    }),
  );
  const time = new Date(NOW - 90_000).toISOString();
  let answered = false;
  const calls = [];
  const jobs = new JobStore(join(dir, 'operator-inbox-status.json'));
  const dispatcher = createDispatcher(
    config,
    jobs,
    async (url, init) => {
      const target = new URL(url);
      calls.push(target.pathname);
      assert.equal(init?.method ?? 'GET', 'GET');
      if (target.pathname === '/api/v1/user') return Response.json({ login: 'openhands' });
      if (target.pathname.endsWith('/owner/hello/issues')) {
        assert.equal(target.searchParams.get('type'), 'issues');
        return Response.json([{ number: 7, state: 'open', title: 'Pinned issue title', comments: 2, labels: [] }]);
      }
      if (target.pathname.endsWith('/owner/quiet/issues')) return Response.json([]);
      if (target.pathname.endsWith('/owner/hello/issues/7/comments')) {
        return Response.json([
          {
            id: 20,
            user: { login: 'openhands' },
            created_at: time,
            body: 'Operator question:\nprivate body never returned',
          },
          ...(answered
            ? [{ id: 21, user: { login: 'marcel' }, created_at: new Date(NOW).toISOString(), body: 'Answered' }]
            : []),
        ]);
      }
      assert.fail('Unexpected request: ' + target.pathname);
    },
    quiet,
    () => NOW,
  );
  const app = createApp(config, new DeliveryStore(config.dataFile), fetch, quiet, dispatcher);
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.address().port;
  const get = (path) => fetch(base + path, { headers: { authorization: 'Bearer ' + TOKEN } });
  try {
    await dispatcher.refreshOperatorInbox();
    const before = calls.length;
    const response = await get('/status.json');
    assert.equal(response.status, 200);
    const status = await response.json();
    assert.equal(calls.length, before, 'status reads the snapshot without requesting Forgejo');
    const row = status.waiting_for_human.find((value) => value.reason === 'operator_question');
    assert.equal(row?.issue_url, 'https://forge.example/owner/hello/issues/7');
    assert.equal(row?.since, time);
    assert.equal(row?.pr_url, null);
    assert.equal(row?.title, 'Pinned issue title');
    assert.doesNotMatch(JSON.stringify(status), /private body never returned/);
    const html = renderStatus(status);
    assert.match(html, /Agent is waiting for your answer/);
    assert.ok(html.includes('https://forge.example/owner/hello/issues/7'));
    assert.ok(html.includes(time));
    assert.match(html, /\(2 min\)/);
    assert.equal(calls.filter((path) => path === '/api/v1/user').length, 1);
    answered = true;
    await dispatcher.refreshOperatorInbox();
    const later = await (await get('/status.json')).json();
    assert.equal(
      later.waiting_for_human.some((value) => value.reason === 'operator_question'),
      false,
    );
  } finally {
    await new Promise((resolve) => app.close(resolve));
  }
});

test('status and dashboard HTML carry the page policy and nosniff, while the JSON API keeps its headers', async () => {
  const { base, close } = await serve({ STATUS_TOKEN: TOKEN });
  try {
    const authorized = { authorization: 'Bearer ' + TOKEN };
    const status = await fetch(base + '/status', { headers: authorized });
    assert.equal(status.status, 200);
    const policy = status.headers.get('content-security-policy');
    assert.match(policy, /default-src 'self'/);
    assert.match(policy, /frame-ancestors 'none'/);
    assert.doesNotMatch(policy, /unsafe-/);
    assert.equal(status.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(status.headers.get('x-frame-options'), 'DENY');
    // The one inline stylesheet is allowed by hash, and no element or attribute on the page is inline code.
    const html = await status.text();
    const css = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1];
    assert.ok(css, 'the status page has its stylesheet');
    const hash = createHash('sha256').update(css).digest('base64');
    assert.ok(policy.includes(`style-src 'sha256-${hash}'`), 'the policy allows the stylesheet by hash');
    assert.doesNotMatch(html, /<script|\sstyle="/);

    const dashboard = await fetch(base + '/', { headers: authorized });
    assert.equal(dashboard.status, 200);
    const dashboardPolicy = dashboard.headers.get('content-security-policy');
    assert.match(dashboardPolicy, /default-src 'self'/);
    assert.match(dashboardPolicy, /connect-src 'self'(;|$)/);
    assert.doesNotMatch(dashboardPolicy, /ws:|wss:/);
    assert.match(dashboardPolicy, /frame-ancestors 'none'/);
    assert.doesNotMatch(dashboardPolicy, /unsafe-/);
    assert.equal(dashboard.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(dashboard.headers.get('x-frame-options'), 'DENY');

    for (const path of ['/status.json', '/api/dashboard']) {
      const json = await fetch(base + path, { headers: authorized });
      assert.equal(json.status, 200);
      assert.match(json.headers.get('content-type'), /application\/json/);
      assert.equal(json.headers.get('content-security-policy'), null, path + ' is not HTML');
      assert.equal(json.headers.get('x-frame-options'), null, path + ' is not HTML');
    }
  } finally {
    await close();
  }
});

test('the built dashboard loads its script and stylesheet from its own origin under the policy', async () => {
  const { base, close } = await serve({ STATUS_TOKEN: TOKEN });
  try {
    const authorized = { authorization: 'Bearer ' + TOKEN };
    const html = await (await fetch(base + '/', { headers: authorized })).text();
    // With no inline script or style in the built page, script-src and style-src need nothing beyond 'self'.
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/, 'no inline script');
    assert.doesNotMatch(html, /<style[\s>]|\sstyle="/, 'no inline style');
    const assets = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map((match) => match[1]);
    assert.ok(
      assets.some((path) => path.endsWith('.js')),
      'the page names its script',
    );
    for (const path of assets) {
      assert.ok(path.startsWith('/') && !path.startsWith('//'), path + ' is same-origin');
      const response = await fetch(base + path, { headers: authorized });
      assert.equal(response.status, 200, path + ' loads');
    }
    const script = assets.find((path) => path.endsWith('.js'));
    assert.match(await (await fetch(base + script, { headers: authorized })).text(), /Agent activity/);
  } finally {
    await close();
  }
});
