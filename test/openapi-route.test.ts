// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { createApp } from '#src/server/app.js';
import { DeliveryStore } from '#src/store/deliveries.js';
import { JobStore } from '#src/store/jobs.js';

async function serve(extra, run) {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-openapi-'));
  const config = loadConfig({
    FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
    OPENHANDS_API_KEY: 'openhands-test-key-long-enough',
    OPENHANDS_API_URL: 'http://127.0.0.1:9999/',
    LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222' } }),
    ALLOWED_REPOS: 'owner/repo',
    DATA_FILE: join(dir, 'deliveries.json'),
    JOBS_FILE: join(dir, 'jobs.json'),
    ...extra,
  });
  const logger = { error() {}, log() {} };
  const upstream = async () => {
    throw new Error('unexpected upstream request');
  };
  const dispatcher = createDispatcher(config, new JobStore(config.jobsFile), upstream, logger, Date.now);
  const server = createApp(config, new DeliveryStore(config.dataFile), upstream, logger, dispatcher);
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await run('http://127.0.0.1:' + server.address().port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
}

const served = async (base, path = '/openapi.yaml') => {
  const response = await fetch(base + path);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/yaml; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(await response.text(), /^openapi: 3\.2/);
};

test('GET /openapi.yaml answers the document without a token', async () => {
  await serve({ STATUS_TOKEN: 'status-token-long-enough' }, async (base) => {
    await served(base);
    await served(base, '/openapi.yaml?v=1');
  });
  await serve({}, async (base) => {
    await served(base);
    assert.equal((await fetch(base + '/status.json')).status === 200, false);
  });
});

test('POST /openapi.yaml is not served as the document', async () => {
  await serve({}, async (base) => {
    const response = await fetch(base + '/openapi.yaml', { method: 'POST', body: '{}' });
    assert.notEqual(response.status, 200);
    assert.doesNotMatch(await response.text(), /openapi: 3\.2/);
  });
});
