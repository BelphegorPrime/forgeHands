import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { loadConfig } from '../src/config.ts';
import { createApp } from '../src/server/app.ts';
import { statusSessionCookie } from '../src/server/auth.ts';
import { DeliveryStore } from '../src/store/deliveries.ts';
import { JobStore } from '../src/store/jobs.ts';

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

async function serve(t: TestContext, extra: NodeJS.ProcessEnv) {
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
  const dispatcher = config.mode === 'direct' ? new Dispatcher(config, jobs, upstream, logger) : undefined;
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
  return { get, post, jobsDir, audit };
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
  const { get, post } = await serve(t, { CONTROL_TOKEN: token, STATUS_TOKEN: statusToken });
  for (const headers of [
    {},
    { authorization: `Bearer ${statusToken}` },
    { authorization: `Basic ${Buffer.from(`user:${token}`).toString('base64')}` },
    { cookie: statusSessionCookie(statusToken) },
    { cookie: statusSessionCookie(token) },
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

test('control is absent when unset (even with public status) and outside direct mode', async (t) => {
  for (const extra of [
    { STATUS_PUBLIC: '1' },
    { STATUS_TOKEN: statusToken },
    {
      OPENHANDS_API_URL: '',
      OPENHANDS_WEBHOOK_URL: 'http://agent.test',
      OPENHANDS_WEBHOOK_SECRET: 'synthetic-webhook-secret',
      CONTROL_TOKEN: token,
    },
  ]) {
    const { get, post } = await serve(t, extra);
    assert.equal((await get('', bearer)).status, 404);
    for (const action of ['drain', 'pause', 'resume']) assert.equal((await post(action, null)).status, 404);
  }
});
