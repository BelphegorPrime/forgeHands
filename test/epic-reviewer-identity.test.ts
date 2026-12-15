import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { type TestContext, test } from 'node:test';
import { verifyReviewerIdentity } from '#src/agent/epic-reviewer-identity.js';
import { loadConfig } from '#src/config.js';
import type { DirectConfig } from '#src/types.js';
import { env } from './helpers/direct.ts';

const REPO = 'owner/hello';
const PROFILE = '11111111-1111-4111-8111-111111111111';
const KEY_ENV = 'REVIEWER_KEY';
const KEY_VALUE = 'key-secret-value';
const METADATA_TOKEN = 'metadata-token-value';
const FORGE_TOKEN_VALUE = 'tok-secret-value'; // the env() default for FORGE_TOKEN
const FINGERPRINT = 'SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s';
const KEY_ID = 12;
const BODY_MARKER = 'RESPONSE-BODY-SECRET-MARKER';

type Result = Awaited<ReturnType<typeof verifyReviewerIdentity>>;
type Recorded = { method?: string; url?: string; headers: IncomingHttpHeaders; body: string };

// The reviewer key value must be set while the config is parsed; it is restored when the test ends.
function reviewerKey(t: TestContext) {
  const previous = process.env[KEY_ENV];
  process.env[KEY_ENV] = KEY_VALUE;
  t.after(() => {
    if (previous === undefined) delete process.env[KEY_ENV];
    else process.env[KEY_ENV] = previous;
  });
}

function baseEnv(url: string, extra: Record<string, string> = {}): Record<string, string> {
  return env({
    EPIC_MANAGED_REPOS: REPO,
    EPIC_REVIEWERS: JSON.stringify({
      [REPO]: { profile: PROFILE, key_secret: KEY_ENV, key_id: KEY_ID, fingerprint: FINGERPRINT },
    }),
    EPIC_REVIEWER_METADATA_TOKEN: METADATA_TOKEN,
    FORGE_URL: url,
    [KEY_ENV]: KEY_VALUE,
    ...extra,
  });
}

function configure(t: TestContext, url: string, extra: Record<string, string> = {}): DirectConfig {
  reviewerKey(t);
  return loadConfig(baseEnv(url, extra)) as DirectConfig;
}

// A real Forgejo stand-in on 127.0.0.1 that records every request it receives.
async function forgeServer(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; requests: Recorded[] }> {
  const requests: Recorded[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      handler(req, res);
    });
  });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

function json(status: number, body: unknown) {
  return (_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
}

const key = (overrides: Record<string, unknown> = {}) => ({
  id: KEY_ID,
  read_only: true,
  fingerprint: FINGERPRINT,
  ...overrides,
});

function expectUnavailable(result: Result) {
  assert.deepEqual(result, { ok: false, reason: 'metadata unavailable' });
}

// No reason may carry the private key value, the metadata token, the forge token or a response body.
function assertCleanReason(result: Result) {
  if (result.ok) assert.fail('expected the identity check to refuse');
  for (const secret of [KEY_VALUE, METADATA_TOKEN, FORGE_TOKEN_VALUE, BODY_MARKER]) {
    assert.ok(!result.reason.includes(secret), 'the reason must not carry ' + secret);
  }
}

function assertOnlyMetadataToken(requests: Recorded[]) {
  for (const request of requests) {
    assert.equal(request.headers.authorization, 'token ' + METADATA_TOKEN);
    const seen = JSON.stringify(request);
    assert.ok(!seen.includes(KEY_VALUE), 'the private key value must never reach the forge');
    assert.ok(!seen.includes(FORGE_TOKEN_VALUE), 'the forge token must never be sent');
  }
}

test('a read-only reviewer key with the configured id and fingerprint is allowed', async (t) => {
  const server = await forgeServer(t, json(200, key()));
  const config = configure(t, server.url);
  const result = await verifyReviewerIdentity(config, ' Owner/Hello ', fetch);
  assert.deepEqual(result, { ok: true });
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0].method, 'GET');
  assert.equal(server.requests[0].url, `/api/v1/repos/owner/hello/keys/${KEY_ID}`);
  assertOnlyMetadataToken(server.requests);
});

test('a repository outside the managed set is not allowed and is never queried', async (t) => {
  const server = await forgeServer(t, json(200, key()));
  const config = configure(t, server.url);
  const result = await verifyReviewerIdentity(config, 'owner/other', fetch);
  assert.deepEqual(result, { ok: false, reason: 'repository not managed' });
  assert.equal(server.requests.length, 0);
});

test('a managed repository without a reviewer entry is not allowed', async (t) => {
  const server = await forgeServer(t, json(200, key()));
  reviewerKey(t);
  const config = loadConfig(env({ EPIC_MANAGED_REPOS: REPO, FORGE_URL: server.url }));
  const result = await verifyReviewerIdentity(config, REPO, fetch);
  assert.deepEqual(result, { ok: false, reason: 'no reviewer configured' });
  assert.equal(server.requests.length, 0);
});

test('a missing metadata token is not allowed', async (t) => {
  const server = await forgeServer(t, json(200, key()));
  const config: DirectConfig = { ...configure(t, server.url), epicReviewerMetadataToken: null };
  const result = await verifyReviewerIdentity(config, REPO, fetch);
  assert.deepEqual(result, { ok: false, reason: 'no metadata token' });
  assert.equal(server.requests.length, 0);
});

test('a missing forge url is not allowed', async (t) => {
  const server = await forgeServer(t, json(200, key()));
  const config: DirectConfig = { ...configure(t, server.url), forgeAccess: null };
  const result = await verifyReviewerIdentity(config, REPO, fetch);
  assert.deepEqual(result, { ok: false, reason: 'no forge url' });
  assert.equal(server.requests.length, 0);
});

test('an empty reviewer key environment value is not allowed', async (t) => {
  const server = await forgeServer(t, json(200, key()));
  const config = configure(t, server.url);
  delete process.env[KEY_ENV];
  const result = await verifyReviewerIdentity(config, REPO, fetch);
  assert.deepEqual(result, { ok: false, reason: 'reviewer key missing' });
  assert.equal(server.requests.length, 0);
});

for (const status of [401, 403, 404, 500]) {
  test('a metadata response with HTTP ' + status + ' is unavailable', async (t) => {
    const server = await forgeServer(t, json(status, { note: BODY_MARKER }));
    const config = configure(t, server.url);
    const result = await verifyReviewerIdentity(config, REPO, fetch);
    expectUnavailable(result);
    assertCleanReason(result);
    assertOnlyMetadataToken(server.requests);
  });
}

test('a metadata request that times out is unavailable', async (t) => {
  const server = await forgeServer(t, () => {}); // never answers; the short signal aborts it
  const config = configure(t, server.url);
  const shortFetch: typeof fetch = (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(100) });
  const result = await verifyReviewerIdentity(config, REPO, shortFetch);
  expectUnavailable(result);
  assertCleanReason(result);
});

test('a metadata response that is not valid JSON is unavailable', async (t) => {
  const server = await forgeServer(t, json(200, BODY_MARKER + '{'));
  const config = configure(t, server.url);
  const result = await verifyReviewerIdentity(config, REPO, fetch);
  expectUnavailable(result);
  assertCleanReason(result);
});

test('a key without read_only is not read-only', async (t) => {
  const server = await forgeServer(t, json(200, { id: KEY_ID, fingerprint: FINGERPRINT, note: BODY_MARKER }));
  const config = configure(t, server.url);
  const result = await verifyReviewerIdentity(config, REPO, fetch);
  assert.deepEqual(result, { ok: false, reason: 'key not read-only' });
  assertCleanReason(result);
});

test('a string "true" read_only is not read-only', async (t) => {
  const server = await forgeServer(t, json(200, key({ read_only: 'true' })));
  const config = configure(t, server.url);
  const result = await verifyReviewerIdentity(config, REPO, fetch);
  assert.deepEqual(result, { ok: false, reason: 'key not read-only' });
  assertCleanReason(result);
});

test('a false read_only is not read-only', async (t) => {
  const server = await forgeServer(t, json(200, key({ read_only: false })));
  const config = configure(t, server.url);
  const result = await verifyReviewerIdentity(config, REPO, fetch);
  assert.deepEqual(result, { ok: false, reason: 'key not read-only' });
  assertCleanReason(result);
});

test('a key with the wrong id is a mismatch', async (t) => {
  const server = await forgeServer(t, json(200, key({ id: KEY_ID + 1, note: BODY_MARKER })));
  const config = configure(t, server.url);
  const result = await verifyReviewerIdentity(config, REPO, fetch);
  assert.deepEqual(result, { ok: false, reason: 'key mismatch' });
  assertCleanReason(result);
});

test('a key with the wrong fingerprint is a mismatch', async (t) => {
  const server = await forgeServer(t, json(200, key({ fingerprint: 'SHA256:' + 'a'.repeat(43) })));
  const config = configure(t, server.url);
  const result = await verifyReviewerIdentity(config, REPO, fetch);
  assert.deepEqual(result, { ok: false, reason: 'key mismatch' });
  assertCleanReason(result);
});
