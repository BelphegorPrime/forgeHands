// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { createApp } from '#src/server/app.js';
import { DeliveryStore } from '#src/store/deliveries.js';
import { JobStore } from '#src/store/jobs.js';
import { verifyForgejoSignature } from '#src/webhook/security.js';
import { ctx, env } from './helpers/direct.ts';

// The intake checks of the forge webhook, in front of the dispatcher: media type, signature, JSON and the allowlist.
let server;
let base;
let directory;
const repo = 'owner/hello-world';
let config;
function fixture(overrides = {}) {
  return {
    action: 'labeled',
    label: { name: 'ai:ready' },
    repository: { full_name: repo, clone_url: 'https://forge.example/owner/hello-world.git' },
    issue: { number: 12, title: 'Add greeting', body: 'Implement hello', labels: [{ name: 'ai:ready' }] },
    sender: { login: 'tester' },
    ...overrides,
  };
}
function post(body, opts = {}) {
  return postRaw(Buffer.from(JSON.stringify(body)), opts);
}
async function postRaw(raw, opts = {}) {
  const signature = createHmac('sha256', config.forgejoSecret).update(raw).digest('hex');
  return fetch(base + '/webhooks/forgejo', {
    method: 'POST',
    headers: {
      'content-type': opts.contentType ?? 'application/json',
      'x-forgejo-event': opts.event || 'issues',
      'x-forgejo-signature': opts.signature ?? signature,
      'x-gitea-delivery': opts.delivery || 'delivery-001',
    },
    body: raw,
  });
}
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'forgehands-'));
  ctx.dir = directory; // the shared test env reads its default paths from here
  config = loadConfig(
    env({
      FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
      ALLOWED_REPOS: repo,
      DATA_FILE: join(directory, 'deliveries.json'),
      JOBS_FILE: join(directory, 'jobs.json'),
    }),
  );
  const store = new DeliveryStore(config.dataFile);
  await store.load();
  const jobs = new JobStore(config.jobsFile);
  const upstream = async () => {
    throw new Error('unexpected upstream request');
  };
  const dispatcher = createDispatcher(config, jobs, upstream, { error() {}, log() {} }, Date.now);
  server = createApp(config, store, upstream, { error() {}, log() {} }, dispatcher);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
});

test('the webhook checks media type and signature before parsing JSON syntax', async () => {
  const malformed = Buffer.from('{');
  for (const [options, status, error] of [
    [{ contentType: 'text/plain', signature: 'invalid' }, 415, 'expected_json'],
    [{ signature: 'invalid' }, 401, 'invalid_signature'],
    [{ contentType: 'Application/Json; charset=utf-8' }, 400, 'invalid_json'],
  ]) {
    const response = await postRaw(malformed, options);
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error });
  }
});

test('a forged signature is refused, and a malformed one is false without throwing', async () => {
  const response = await post(fixture(), { signature: '0'.repeat(64), delivery: 'delivery-002' });
  assert.equal(response.status, 401);
  assert.equal(verifyForgejoSignature(config.forgejoSecret, Buffer.from('{}'), 'sha256=123'), false);
});

test('a repository outside ALLOWED_REPOS is ignored', async () => {
  const response = await post(fixture({ repository: { full_name: 'other/repo' } }), { delivery: 'delivery-003' });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).status, 'ignored');
});

test('parsed values that are not events reach the normalizer instead of failing the JSON check', async () => {
  for (const payload of [null, [], 1, 'text']) {
    const response = await post(payload, { delivery: 'delivery-non-event' });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { status: 'ignored' });
  }
});

test('the health check is answered without a token', async () => {
  const response = await fetch(base + '/healthz');
  assert.equal(response.status, 200);
});
