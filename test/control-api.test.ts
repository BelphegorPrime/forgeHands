import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { LimitsSnapshot } from '#src/agent/control-limits.js';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { createApp } from '#src/server/app.js';
import { statusSessionCookie } from '#src/server/auth.js';
import { DeliveryStore } from '#src/store/deliveries.js';
import { JobStore } from '#src/store/jobs.js';

const token = 'synthetic-control-token';
const statusToken = 'synthetic-status-token';
const env = {
  FORGE_WEBHOOK_SECRET: 'synthetic-forge-webhook',
  ALLOWED_REPOS: 'owner/repo',
  FORGE_URL: 'http://forge.test',
  FORGE_TOKEN: 'forge-token',
  OPENHANDS_API_URL: 'http://agent.test',
  OPENHANDS_API_KEY: 'agent-token',
  LABEL_ROUTES: '{"ai:ready":{"profile":"22222222-2222-4222-8222-222222222222"}}',
};
const bearer = { authorization: `Bearer ${token}` };
// A generation that no process of these tests has; a cookie signed with it is refused.
const GENERATION = 'A'.repeat(22);

// A real status session from the server, the way a browser gets one: a bearer request answers with the Set-Cookie.
async function sessionCookie(status: (headers: RequestInit['headers']) => Promise<Response>, statusToken: string) {
  const cookie = (await status({ authorization: `Bearer ${statusToken}` })).headers.get('set-cookie');
  assert.ok(cookie);
  return cookie.split(';')[0];
}

async function serve(t: TestContext, extra: NodeJS.ProcessEnv, now = Date.now) {
  const dir = await mkdtemp(join(tmpdir(), 'control-api-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = loadConfig({ ...env, ...extra, DATA_FILE: join(dir, 'deliveries.json') });
  const jobsDir = join(dir, 'ledger');
  await mkdir(jobsDir);
  const jobs = new JobStore(join(jobsDir, 'jobs.json'));
  const audit: unknown[][] = [];
  const logger = {
    error() {},
    log(...args: unknown[]) {
      audit.push(args);
    },
  };
  const upstream = async () => {
    throw new Error('unexpected upstream request');
  };
  const dispatcher = createDispatcher(config, jobs, upstream, logger, now);
  const server = createApp(config, new DeliveryStore(config.dataFile), upstream, logger, dispatcher);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const get = (suffix = '', headers?: RequestInit['headers']) =>
    fetch(`http://127.0.0.1:${address.port}/api/control${suffix}`, { headers });
  const post = (action: string, body: unknown, headers: Record<string, string> = bearer) =>
    fetch(`http://127.0.0.1:${address.port}/api/control/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const control = (options?: RequestInit) => fetch(`http://127.0.0.1:${address.port}/api/control/limits`, options);
  const status = (headers?: RequestInit['headers']) =>
    fetch(`http://127.0.0.1:${address.port}/status.json`, { headers });
  return { get, post, jobsDir, audit, dispatcher, control, status, config };
}

test('control token configuration rejects short, whitespace, shared and agent secret values', () => {
  for (const extra of [
    { CONTROL_TOKEN: 'short' },
    { CONTROL_TOKEN: `${token} ` },
    { CONTROL_TOKEN: token, STATUS_TOKEN: token },
    { AGENT_SECRETS: 'CONTROL_TOKEN' },
  ])
    assert.throws(() => loadConfig({ ...env, ...extra }), /CONTROL_TOKEN/);
});

test('control requires its dedicated bearer and rejects status auth and query credentials', async (t) => {
  const { get, post, status } = await serve(t, { CONTROL_TOKEN: token, STATUS_TOKEN: statusToken });
  const session = await sessionCookie(status, statusToken);
  for (const headers of [
    {},
    { authorization: `Bearer ${statusToken}` },
    { authorization: `Basic ${Buffer.from(`user:${token}`).toString('base64')}` },
    { cookie: session },
    { cookie: statusSessionCookie(token, GENERATION) },
  ]) {
    const response = await get('', headers);
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate') ?? '', /^Bearer\b/);
  }
  assert.equal((await get(`?token=${token}`)).status, 401);
  assert.equal((await post('drain', null, {})).status, 401);
  assert.equal((await get('', bearer)).status, 200);
  assert.equal((await get('/pause', bearer)).status, 404);
  assert.equal((await post('other', {}, bearer)).status, 404);
});

test('control validates scopes and reasons and returns the persisted snapshot', async (t) => {
  const { get, post, jobsDir, audit } = await serve(t, { CONTROL_TOKEN: token });
  for (const body of [
    null,
    [],
    {},
    { reason: 1 },
    { reason: ' ' },
    { reason: 'a'.repeat(501) },
    { reason: '\nmaintenance' },
    { reason: token },
    { reason: 'test', repository: 'owner/other' },
    { reason: 'test', route: 'AI:READY' },
    { reason: 'test', route: 'ai:ready', repository: 'owner/repo' },
    ...[
      'MERGE_POLICY',
      'ALLOWED_REPOS',
      'LABEL_ROUTES',
      'ALLOWED_SENDERS',
      'STATUS_TOKEN',
      'STATUS_PUBLIC',
      'CONTROL_TOKEN',
    ].map((key) => ({ reason: 'test', [key]: true })),
  ]) {
    assert.equal((await post('pause', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await post('pause', { reason: 'a'.repeat(2 ** 21) })).status, 413);
  const response = await post('pause', { reason: ' maintenance ', repository: ' Owner/REPO ' });
  assert.equal(response.status, 200);
  const snapshot = (await response.json()) as { scopes: { scope: string; since: string | null }[] };
  const entry = snapshot.scopes.find((item: { scope: string }) => item.scope === 'repository:owner/repo');
  assert.ok(entry);
  assert.deepEqual(entry, {
    scope: 'repository:owner/repo',
    state: 'paused',
    active_runs: 0,
    since: entry.since,
    actor: 'CONTROL_TOKEN',
    reason: 'maintenance',
  });
  assert.ok(entry.since);
  assert.deepEqual(await (await get('', bearer)).json(), snapshot);
  assert.equal(audit.length, 1);
  assert.ok(!JSON.stringify(audit).includes(token));
  await rename(jobsDir, `${jobsDir}-offline`);
  await writeFile(jobsDir, 'not a directory');
  assert.equal((await post('resume', { reason: 'end', repository: 'owner/repo' })).status, 500);
  assert.deepEqual(await (await get('', bearer)).json(), snapshot);
  assert.equal(audit.length, 1);
});

test('control is absent when unset, even with public status', async (t) => {
  for (const extra of [{ STATUS_PUBLIC: '1' }, { STATUS_TOKEN: statusToken }]) {
    const { get, post } = await serve(t, extra);
    assert.equal((await get('', bearer)).status, 404);
    for (const action of ['drain', 'pause', 'resume']) assert.equal((await post(action, null)).status, 404);
  }
});

test('temporary limits through HTTP persist, survive restart, expire once and can be restored early', async (t) => {
  let now = Date.now();
  const { config, control, jobsDir, audit, dispatcher } = await serve(
    t,
    { CONTROL_TOKEN: token, STATUS_PUBLIC: '1' },
    () => now,
  );
  const post = (body: unknown, headers: Record<string, string> = bearer) =>
    control({
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const proposed = {
    reason: 'smaller deployment window',
    expires_in_minutes: 1,
    max_concurrent: 1,
    max_concurrent_per_tier: { default: 1 },
    max_runs_per_hour: 2,
  };
  const unauthenticated = await post(proposed, {});
  assert.equal(unauthenticated.status, 401);
  assert.match(unauthenticated.headers.get('www-authenticate') ?? '', /^Bearer\b/);

  const set = await post(proposed);
  assert.equal(set.status, 200);
  const snapshot = (await set.json()) as LimitsSnapshot;
  assert.deepEqual(snapshot, {
    configured: { max_concurrent: 4, max_concurrent_per_tier: { default: 2 }, max_runs_per_hour: 30 },
    effective: { max_concurrent: 1, max_concurrent_per_tier: { default: 1 }, max_runs_per_hour: 2 },
    expires_at: new Date(now + 60000).toISOString(),
  });

  // The write is durable before the response, so a fresh store sees the unexpired override.
  await dispatcher?.tick();
  const resumedJobs = new JobStore(join(jobsDir, 'jobs.json'));
  await resumedJobs.load();
  assert.deepEqual(resumedJobs.meta.limit_override, {
    action: 'set',
    overrides: { max_concurrent: 1, max_concurrent_per_tier: { default: 1 }, max_runs_per_hour: 2 },
    expiresAt: now + 60000,
    changedAt: now,
    actor: 'CONTROL_TOKEN',
    reason: 'smaller deployment window',
  });
  const resumed = createDispatcher(
    config,
    resumedJobs,
    async () => {
      throw Error('unexpected upstream');
    },
    {
      log(...args) {
        audit.push(args);
      },
      error() {},
    },
    () => now,
  );
  await resumed.tick();
  assert.equal(resumedJobs.meta.limit_override?.action, 'set');
  now += 60000;
  await resumed.tick();
  await resumed.tick();
  assert.equal(resumedJobs.meta.limit_override?.action, 'expire');
  assert.equal(audit.filter((row) => row[0] === 'Control limits expired').length, 1);

  const cleared = await control({ method: 'DELETE', headers: bearer });
  assert.equal(cleared.status, 200);
  const restored = (await cleared.json()) as LimitsSnapshot;
  assert.deepEqual(restored.effective, restored.configured);
  assert.equal(restored.expires_at, null);
  assert.equal(dispatcher?.jobs.meta.limit_override?.action, 'clear');
  assert.ok(!JSON.stringify(audit).includes(token));
});

test('a later limits mutation replaces the whole override and DELETE restores the configured values', async (t) => {
  let now = Date.now();
  const { control, dispatcher } = await serve(t, { CONTROL_TOKEN: token }, () => now);
  const post = (body: unknown) =>
    control({
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify(body),
    });

  const first = (await (
    await post({ reason: 'first', expires_in_minutes: 60, max_concurrent: 1 })
  ).json()) as LimitsSnapshot;
  assert.equal(first.effective.max_concurrent, 1);
  assert.equal(first.effective.max_runs_per_hour, 30);
  assert.equal(first.expires_at, new Date(now + 60 * 60000).toISOString());

  now += 1000;
  const second = (await (
    await post({ reason: 'second', expires_in_minutes: 120, max_runs_per_hour: 2 })
  ).json()) as LimitsSnapshot;
  // A replacement does not merge: the omitted global cap returns to its configured value.
  assert.equal(second.effective.max_concurrent, 4);
  assert.equal(second.effective.max_runs_per_hour, 2);
  assert.equal(second.expires_at, new Date(now + 120 * 60000).toISOString());
  assert.equal(dispatcher?.jobs.meta.limit_override?.action, 'set');

  const cleared = (await (await control({ method: 'DELETE', headers: bearer })).json()) as LimitsSnapshot;
  assert.deepEqual(cleared.effective, cleared.configured);
  assert.equal(cleared.expires_at, null);
  assert.equal(dispatcher?.jobs.meta.limit_override?.action, 'clear');
});

test('runtime limit mutations accept only the documented envelope and keep the override on rejection', async (t) => {
  const { control, dispatcher } = await serve(t, { CONTROL_TOKEN: token });
  const post = (body: unknown, headers: Record<string, string> = bearer) =>
    control({
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const wrongType = await control({
    method: 'POST',
    headers: bearer,
    body: JSON.stringify({ reason: 'x', expires_in_minutes: 30, max_concurrent: 1 }),
  });
  assert.equal(wrongType.status, 400);
  assert.deepEqual(await wrongType.json(), { error: 'expected_json' });

  const accepted = await post({ reason: 'deployment', expires_in_minutes: 30, max_concurrent: 2 });
  assert.equal(accepted.status, 200);
  const active = structuredClone(dispatcher?.jobs.meta.limit_override);

  const rejected: unknown[] = [
    null,
    [],
    {},
    { reason: 'x', expires_in_minutes: 30 },
    { reason: 'x', max_concurrent: 1 },
    { reason: 'x', expires_in_minutes: 0, max_concurrent: 1 },
    { reason: 'x', expires_in_minutes: 10081, max_concurrent: 1 },
    { reason: 'x', expires_in_minutes: 1.5, max_concurrent: 1 },
    { reason: 'x', expires_in_minutes: '30', max_concurrent: 1 },
    { expires_in_minutes: 30, max_concurrent: 1 },
    { reason: ' ', expires_in_minutes: 30, max_concurrent: 1 },
    { reason: 'a'.repeat(501), expires_in_minutes: 30, max_concurrent: 1 },
    { reason: '\nmaintenance', expires_in_minutes: 30, max_concurrent: 1 },
    { reason: token, expires_in_minutes: 30, max_concurrent: 1 },
    { reason: 'x', expires_in_minutes: 30, max_concurrent: 0 },
    { reason: 'x', expires_in_minutes: 30, max_concurrent: 101 },
    { reason: 'x', expires_in_minutes: 30, max_concurrent: '1' },
    { reason: 'x', expires_in_minutes: 30, max_concurrent: 1.5 },
    { reason: 'x', expires_in_minutes: 30, max_runs_per_hour: 10001 },
    { reason: 'x', expires_in_minutes: 30, max_concurrent_per_tier: { unknown: 1 } },
    { reason: 'x', expires_in_minutes: 30, max_concurrent_per_tier: { default: 0 } },
    ...[
      'merge_policy',
      'allowed_repos',
      'routes',
      'senders',
      'tokens',
      'MERGE_POLICY',
      'MAX_CONCURRENT',
      'MAX_RUNS_PER_HOUR',
      'EXPIRES_IN_MINUTES',
      'REASON',
    ].map((key) => ({ reason: 'x', expires_in_minutes: 30, max_concurrent: 1, [key]: true })),
  ];
  for (const body of rejected) {
    const response = await post(body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  // A range error names the allowed bounds but never echoes what the caller sent.
  const range = await post({ reason: 'x', expires_in_minutes: 30, max_concurrent: 101 });
  const rangeBody = (await range.json()) as { error: string; message?: string };
  assert.equal(rangeBody.error, 'invalid_body');
  assert.match(rangeBody.message ?? '', /MAX_CONCURRENT must be an integer between 1 and 100/);
  assert.ok(!JSON.stringify(rangeBody).includes('101'));
  assert.deepEqual(dispatcher?.jobs.meta.limit_override, active);
});

test('runtime limit mutations use only the dedicated control bearer', async (t) => {
  const { control, status } = await serve(t, { CONTROL_TOKEN: token, STATUS_TOKEN: statusToken });
  // The right bearer goes first: the failed attempts below would trip the per-address throttle and refuse it.
  assert.equal((await control({ method: 'DELETE', headers: bearer })).status, 200);
  const session = await sessionCookie(status, statusToken);
  for (const headers of [
    {},
    { authorization: `Bearer ${statusToken}` },
    { authorization: `Basic ${Buffer.from(`user:${token}`).toString('base64')}` },
    { cookie: session },
    { cookie: statusSessionCookie(token, GENERATION) },
  ]) {
    for (const method of ['POST', 'DELETE']) {
      const response = await control({
        method,
        headers: method === 'POST' ? { 'content-type': 'application/json', ...headers } : headers,
        ...(method === 'POST'
          ? { body: JSON.stringify({ reason: 'x', expires_in_minutes: 5, max_concurrent: 1 }) }
          : {}),
      });
      assert.equal(response.status, 401, `${method} ${JSON.stringify(headers)}`);
      assert.match(response.headers.get('www-authenticate') ?? '', /^Bearer\b/);
    }
  }
  for (const extra of [{ STATUS_PUBLIC: '1' }, { STATUS_TOKEN: statusToken }]) {
    const { control: disabled } = await serve(t, extra);
    for (const method of ['POST', 'DELETE']) assert.equal((await disabled({ method, headers: bearer })).status, 404);
  }
});

test('the status session revoke route needs the control bearer and ends every status session', async (t) => {
  const { get, post, status } = await serve(t, { CONTROL_TOKEN: token, STATUS_TOKEN: statusToken });
  const session = await sessionCookie(status, statusToken);
  const sessionOnly = { cookie: session };
  assert.equal((await status(sessionOnly)).status, 200);
  for (const headers of [{}, { authorization: `Bearer ${statusToken}` }, sessionOnly]) {
    const response = await post('status-sessions/revoke', null, headers as Record<string, string>);
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate') ?? '', /^Bearer\b/);
  }
  assert.equal((await status(sessionOnly)).status, 200, 'a refused revoke ends nothing');
  assert.equal((await post('status-sessions/revoke', null, bearer)).status, 200);
  assert.equal((await status(sessionOnly)).status, 401, 'the session from before the revoke is refused');
  const fresh = await sessionCookie(status, statusToken);
  assert.notEqual(fresh, session);
  assert.equal((await status({ cookie: fresh })).status, 200, 'a fresh login after the revoke works');
  assert.equal((await get('', { cookie: fresh })).status, 401, 'the control read stays closed to a status session');
});

test('the status session revoke route answers 404 without a control token', async (t) => {
  const { post } = await serve(t, { STATUS_TOKEN: statusToken });
  assert.equal((await post('status-sessions/revoke', null, { authorization: `Bearer ${statusToken}` })).status, 404);
});
