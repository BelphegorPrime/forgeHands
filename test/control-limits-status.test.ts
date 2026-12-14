import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { loadConfig } from '../src/config.ts';
import { createApp } from '../src/server/app.ts';
import { DeliveryStore } from '../src/store/deliveries.ts';
import { JobStore } from '../src/store/jobs.ts';

const statusToken = 'synthetic-status-token';
const controlToken = 'synthetic-control-token';
// A configured tier that needs HTML escaping, as a route tier is free text in LABEL_ROUTES.
const tier = 'oncall<&"\'>';

const env = {
  FORGE_WEBHOOK_SECRET: 'synthetic-forge-webhook',
  ALLOWED_REPOS: 'owner/repo',
  FORGE_URL: 'http://forge.test',
  FORGE_TOKEN: 'forge-token',
  OPENHANDS_API_URL: 'http://agent.test',
  OPENHANDS_API_KEY: 'agent-token',
  LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222', tier } }),
  STATUS_TOKEN: statusToken,
  CONTROL_TOKEN: controlToken,
};

async function serve(t: TestContext, now: () => number) {
  const dir = await mkdtemp(join(tmpdir(), 'control-limits-status-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = loadConfig({ ...env, DATA_FILE: join(dir, 'deliveries.json') });
  const jobsDir = join(dir, 'ledger');
  await mkdir(jobsDir);
  const jobs = new JobStore(join(jobsDir, 'jobs.json'));
  const logger = { error() {}, log() {} };
  const upstream = async () => {
    throw Error('unexpected upstream request');
  };
  if (config.mode !== 'direct') throw Error('control limits status test requires direct mode');
  const dispatcher = new Dispatcher(config, jobs, upstream, logger, now);
  const server = createApp(config, new DeliveryStore(config.dataFile), upstream, logger, dispatcher);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const get = (path: string, token?: string) =>
    fetch(base + path, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  const limits = (body: unknown) =>
    fetch(base + '/api/control/limits', {
      method: 'POST',
      headers: { authorization: `Bearer ${controlToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  return { config, jobs, get, limits };
}

test('status reports configured and effective limits and the exact expiry without a dispatch tick', async (t) => {
  let now = Date.UTC(2026, 0, 2, 3, 4, 5);
  const { get, limits } = await serve(t, () => now);

  // The status views stay behind status authentication; only CONTROL_TOKEN does not open them.
  for (const path of ['/status', '/status.json']) {
    assert.equal((await get(path)).status, 401);
    assert.equal((await get(path, controlToken)).status, 401);
    assert.equal((await get(path, statusToken)).status, 200);
  }

  const baseline = (await (await get('/status.json', statusToken)).json()) as {
    control: { limits: { configured: unknown; effective: unknown; expires_at: string | null } };
  };
  assert.deepEqual(baseline.control.limits.effective, baseline.control.limits.configured);
  assert.equal(baseline.control.limits.expires_at, null);

  const set = await limits({
    reason: 'short deployment window',
    expires_in_minutes: 1,
    max_concurrent: 1,
    max_concurrent_per_tier: { [tier]: 1 },
    max_runs_per_hour: 2,
  });
  assert.equal(set.status, 200);

  const expiresAt = new Date(now + 60000).toISOString();
  const before = (await (await get('/status.json', statusToken)).json()) as {
    control: {
      limits: {
        configured: {
          max_concurrent: number;
          max_concurrent_per_tier: Record<string, number>;
          max_runs_per_hour: number;
        };
        effective: {
          max_concurrent: number;
          max_concurrent_per_tier: Record<string, number>;
          max_runs_per_hour: number;
        };
        expires_at: string | null;
      };
    };
  };
  assert.deepEqual(before.control.limits, {
    configured: { max_concurrent: 4, max_concurrent_per_tier: { [tier]: 2 }, max_runs_per_hour: 30 },
    effective: { max_concurrent: 1, max_concurrent_per_tier: { [tier]: 1 }, max_runs_per_hour: 2 },
    expires_at: expiresAt,
  });

  const escapedTier = 'oncall&lt;&amp;&quot;&#39;&gt;';
  const beforeHtml = await (await get('/status', statusToken)).text();
  assert.ok(beforeHtml.includes('<tr><td>Global concurrent runs</td><td>4</td><td>1</td></tr>'));
  assert.ok(beforeHtml.includes('<tr><td>Starts per hour</td><td>30</td><td>2</td></tr>'));
  assert.ok(beforeHtml.includes(`<tr><td>Concurrent runs in tier ${escapedTier}</td><td>2</td><td>1</td></tr>`));
  assert.ok(beforeHtml.includes(`<tr><td>Override expires (UTC)</td><td colspan="2">${expiresAt}</td></tr>`));
  assert.ok(beforeHtml.includes('explicit route caps still apply'));
  assert.ok(!beforeHtml.includes(tier));
  assert.ok(!beforeHtml.includes('short deployment window'));
  assert.ok(!beforeHtml.includes(controlToken));
  assert.ok(!beforeHtml.includes(statusToken));

  // GET /api/control keeps its documented shape: scopes and the legacy runtime_limits, never the status-only limits.
  const controlBody = (await (await get('/api/control', controlToken)).json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(controlBody).sort(), ['runtime_limits', 'scopes']);
  assert.ok(!('limits' in controlBody));

  // Exactly at the boundary the snapshot resolves to the configured limits before any dispatch tick expires the record.
  now += 60000;
  const at = (await (await get('/status.json', statusToken)).json()) as typeof before;
  assert.deepEqual(at.control.limits, {
    configured: { max_concurrent: 4, max_concurrent_per_tier: { [tier]: 2 }, max_runs_per_hour: 30 },
    effective: { max_concurrent: 4, max_concurrent_per_tier: { [tier]: 2 }, max_runs_per_hour: 30 },
    expires_at: null,
  });

  const atHtml = await (await get('/status', statusToken)).text();
  assert.ok(atHtml.includes('<tr><td>Global concurrent runs</td><td>4</td><td>4</td></tr>'));
  assert.ok(atHtml.includes('<tr><td>Starts per hour</td><td>30</td><td>30</td></tr>'));
  assert.ok(atHtml.includes(`<tr><td>Concurrent runs in tier ${escapedTier}</td><td>2</td><td>2</td></tr>`));
  assert.ok(atHtml.includes('<tr><td>Override expires (UTC)</td><td colspan="2">no override</td></tr>'));
  assert.ok(!atHtml.includes(`Override expires (UTC)</td><td colspan="2">${expiresAt}`));
});
