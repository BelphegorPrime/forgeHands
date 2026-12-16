import { createDispatcher } from '#src/runtime/dispatcher.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createApp } from '#src/server/app.js';
import { DeliveryStore } from '#src/store/deliveries.js';
import { JobStore } from '#src/store/jobs.js';

test('the removed scenario suite has no run route (404) and no end-to-end section in the status, even with its old setting', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-e2e-removed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const statusToken = 'status-token-long-enough-for-test';
  const config = loadConfig({
    STATUS_TOKEN: statusToken,
    FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
    OPENHANDS_API_KEY: 'openhands-test-key-long-enough',
    OPENHANDS_API_URL: 'http://127.0.0.1:9999/',
    LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222' } }),
    ALLOWED_REPOS: 'owner/repo',
    E2E_REPO: 'owner/repo',
    DATA_FILE: join(dir, 'deliveries.json'),
    JOBS_FILE: join(dir, 'jobs.json'),
  });
  const logger = { error() {}, log() {} };
  const upstream = async () => {
    throw new Error('unexpected upstream request');
  };
  const dispatcher = createDispatcher(config, new JobStore(config.jobsFile), upstream, logger, Date.now);
  const server = createApp(config, new DeliveryStore(config.dataFile), upstream, logger, dispatcher);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const run = await fetch(base + '/e2e/run', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + statusToken },
  });
  assert.equal(run.status, 404);
  const status = await fetch(base + '/status.json', { headers: { authorization: 'Bearer ' + statusToken } });
  assert.equal(status.status, 200);
  const body = (await status.json()) as Record<string, unknown>;
  assert.equal(Object.hasOwn(body, 'e2e'), false);
});
