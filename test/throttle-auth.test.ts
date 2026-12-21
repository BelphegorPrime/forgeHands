import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { createApp } from '#src/server/app.js';
import { AuthThrottle } from '#src/server/throttle.js';
import { DeliveryStore } from '#src/store/deliveries.js';
import { JobStore } from '#src/store/jobs.js';

const token = 'synthetic-control-token';
const wrong = 'synthetic-guessed-token';
const env = {
  FORGE_WEBHOOK_SECRET: 'synthetic-forge-webhook',
  ALLOWED_REPOS: 'owner/repo',
  FORGE_URL: 'http://forge.test',
  FORGE_TOKEN: 'forge-token',
  OPENHANDS_API_URL: 'http://agent.test',
  OPENHANDS_API_KEY: 'agent-token',
  LABEL_ROUTES: '{"ai:ready":{"profile":"22222222-2222-4222-8222-222222222222"}}',
  CONTROL_TOKEN: token,
};

// The clock is moved by hand, so the backoff can be walked through without waiting.
async function serve(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'throttle-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = loadConfig({ ...env, DATA_FILE: join(dir, 'deliveries.json') });
  const jobsDir = join(dir, 'ledger');
  await mkdir(jobsDir);
  const jobs = new JobStore(join(jobsDir, 'jobs.json'));
  const logger = { error() {}, log() {} };
  const upstream = async () => {
    throw new Error('unexpected upstream request');
  };
  const dispatcher = createDispatcher(config, jobs, upstream, logger);
  let now = 1_800_000_000_000;
  const server = createApp(
    config,
    new DeliveryStore(config.dataFile),
    upstream,
    logger,
    dispatcher,
    undefined,
    () => now,
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const drain = (authorization: string | null, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${address.port}/api/control/drain`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...headers,
        ...(authorization === null ? {} : { authorization }),
      },
      body: JSON.stringify({ reason: 'throttle test' }),
    });
  const read = (authorization: string | null, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${address.port}/api/control`, {
      headers: { ...headers, ...(authorization === null ? {} : { authorization }) },
    });
  const failures = async (count: number, headers: Record<string, string> = {}) => {
    for (let index = 0; index < count; index += 1) {
      const response = await drain(`Bearer ${wrong}`, headers);
      assert.equal(response.status, 401);
    }
  };
  const advance = (ms: number) => {
    now += ms;
  };
  return { drain, read, failures, advance };
}

test('the eleventh failed control attempt is refused with 429 and a Retry-After in seconds', async (t) => {
  const { drain, failures } = await serve(t);
  await failures(10);
  const refused = await drain(`Bearer ${wrong}`);
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get('retry-after'), '60');
  assert.deepEqual(await refused.json(), { error: 'too_many_attempts' });
  const correct = await drain(`Bearer ${token}`);
  assert.equal(correct.status, 429, 'a correct token is refused while the address waits');
});

test('the backoff doubles with each further failure and caps at fifteen minutes', async (t) => {
  const { drain, failures, advance } = await serve(t);
  await failures(10);
  const seen: string[] = [];
  for (const expected of ['60', '120', '240', '480', '900', '900']) {
    const refused = await drain(`Bearer ${wrong}`);
    assert.equal(refused.status, 429);
    seen.push(refused.headers.get('retry-after') ?? '');
    assert.equal(seen.at(-1), expected);
    advance(Number(expected) * 1000);
    // The attempt after the wait is allowed and counts as a further failure.
    assert.equal((await drain(`Bearer ${wrong}`)).status, 401);
  }
  assert.deepEqual(seen, ['60', '120', '240', '480', '900', '900']);
});

test('a successful attempt clears the failure counter of its address', async (t) => {
  const { drain, failures } = await serve(t);
  await failures(9);
  assert.equal((await drain(`Bearer ${token}`)).status, 200);
  await failures(10);
  assert.equal((await drain(`Bearer ${wrong}`)).status, 429);
});

test('failures older than the ten minute window do not count toward the limit', async (t) => {
  const { drain, failures, advance } = await serve(t);
  await failures(9);
  advance(10 * 60 * 1000 + 1);
  await failures(9);
  assert.equal((await drain(`Bearer ${wrong}`)).status, 401, 'nine recent failures stay under the limit');
});

test('a forwarded header does not change the key the throttle counts by', async (t) => {
  const { drain } = await serve(t);
  for (let index = 0; index < 10; index += 1) {
    const response = await drain(`Bearer ${wrong}`, { 'x-forwarded-for': `203.0.113.${index}` });
    assert.equal(response.status, 401);
  }
  const refused = await drain(`Bearer ${wrong}`, { 'x-forwarded-for': '198.51.100.9' });
  assert.equal(refused.status, 429, 'a new forwarded address still shares the socket address counter');
});

test('an unknown token and a wrong token get the same 401 response', async (t) => {
  const { drain } = await serve(t);
  const missing = await drain(null);
  const wrongToken = await drain(`Bearer ${wrong}`);
  assert.equal(missing.status, 401);
  assert.equal(wrongToken.status, 401);
  assert.equal(missing.headers.get('www-authenticate'), wrongToken.headers.get('www-authenticate'));
  assert.deepEqual(await missing.json(), await wrongToken.json());
});

test('the read route and the drain route share one failure counter', async (t) => {
  const { drain, read } = await serve(t);
  for (let index = 0; index < 5; index += 1) {
    assert.equal((await read(`Bearer ${wrong}`)).status, 401);
    assert.equal((await drain(`Bearer ${wrong}`)).status, 401);
  }
  assert.equal((await read(`Bearer ${wrong}`)).status, 429);
});

test('the throttle reports the remaining wait rounded up and clears after the wait', () => {
  let now = 0;
  const throttle = new AuthThrottle(() => now);
  for (let index = 0; index < 10; index += 1) throttle.recordFailure('192.0.2.1');
  assert.equal(throttle.refusal('192.0.2.1'), 60);
  now += 59_500;
  assert.equal(throttle.refusal('192.0.2.1'), 1);
  now += 500;
  assert.equal(throttle.refusal('192.0.2.1'), null);
  assert.equal(throttle.refusal('192.0.2.2'), null);
});
