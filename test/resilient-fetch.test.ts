import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Fetch } from '#src/types.js';
import { backoffMs, resilientFetch, type RetryPolicy, retryAfterMs, sleepFor } from '#src/utils/resilient-fetch.js';

const policy: RetryPolicy = { retries: 2, baseDelayMs: 100, maxDelayMs: 1000 };

// A fetch that answers from a script, one entry per attempt. An entry is a status, an Error to throw, or a function for full control.
function scripted(steps: Array<number | Error | ((init: RequestInit) => Response | Promise<Response>)>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const send: Fetch = async (input, init = {}) => {
    calls.push({ url: String(input), init });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step instanceof Error) throw step;
    if (typeof step === 'function') return step(init);
    return new Response(step === 200 ? 'ok' : 'answer ' + step, { status: step });
  };
  return { send, calls };
}

function waits() {
  const delays: number[] = [];
  return { delays, sleep: async (ms: number) => void delays.push(ms) };
}

test('a GET that answers 503 is sent again and the second answer is returned', async () => {
  const { send, calls } = scripted([503, 200]);
  const { delays, sleep } = waits();
  const response = await resilientFetch(send, { timeoutMs: 5000, retry: policy, sleep, random: () => 0 })(
    'https://forge.example/x',
  );
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(delays.length, 1);
});

test('a POST that answers 503 is not sent again, because the server may have acted on it', async () => {
  const { send, calls } = scripted([503, 200]);
  const { sleep } = waits();
  const response = await resilientFetch(send, { timeoutMs: 5000, retry: policy, sleep })('https://forge.example/x', {
    method: 'POST',
    body: '{"body":"a comment"}',
  });
  assert.equal(response.status, 503);
  assert.equal(calls.length, 1);
});

test('a POST that answers 429 is sent again: the request was turned away before it was acted on', async () => {
  const { send, calls } = scripted([429, 201]);
  const { delays, sleep } = waits();
  const response = await resilientFetch(send, { timeoutMs: 5000, retry: policy, sleep, random: () => 0 })(
    'https://forge.example/x',
    { method: 'POST', body: '{}' },
  );
  assert.equal(response.status, 201);
  assert.equal(calls.length, 2);
  assert.equal(delays.length, 1);
});

test('a 429 with Retry-After waits as long as the header says', async () => {
  const { send } = scripted([() => new Response('slow down', { status: 429, headers: { 'retry-after': '3' } }), 200]);
  const { delays, sleep } = waits();
  await resilientFetch(send, { timeoutMs: 5000, retry: { ...policy, maxDelayMs: 5000 }, sleep })(
    'https://forge.example/x',
    {
      method: 'POST',
      body: '{}',
    },
  );
  assert.deepEqual(delays, [3000]);
});

test('a Retry-After longer than the policy maximum returns the failed answer without a wait', async () => {
  const { send, calls } = scripted([
    () => new Response('later', { status: 429, headers: { 'retry-after': '3600' } }),
    200,
  ]);
  const { delays, sleep } = waits();
  const response = await resilientFetch(send, { timeoutMs: 5000, retry: policy, sleep })('https://forge.example/x', {
    method: 'POST',
    body: '{}',
  });
  assert.equal(response.status, 429);
  assert.equal(calls.length, 1);
  assert.deepEqual(delays, []);
});

test('a network error on a GET is retried, a network error on a POST is thrown at once', async () => {
  const get = scripted([new TypeError('fetch failed'), 200]);
  const getWaits = waits();
  const response = await resilientFetch(get.send, {
    timeoutMs: 5000,
    retry: policy,
    sleep: getWaits.sleep,
    random: () => 0,
  })('https://forge.example/x');
  assert.equal(response.status, 200);
  assert.equal(get.calls.length, 2);

  const post = scripted([new TypeError('socket hang up'), 200]);
  await assert.rejects(
    resilientFetch(post.send, { timeoutMs: 5000, retry: policy, sleep: waits().sleep })('https://forge.example/x', {
      method: 'POST',
      body: '{}',
    }),
    /socket hang up/,
  );
  assert.equal(post.calls.length, 1);
});

test('an attempt that outlives its timeout is cut, and a GET is sent again', async () => {
  const hang = (init: RequestInit) =>
    new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
  const { send, calls } = scripted([hang, 200]);
  const response = await resilientFetch(send, { timeoutMs: 20, retry: policy, sleep: waits().sleep })(
    'https://forge.example/x',
  );
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
});

test('a timeout given for one call replaces the default of the client', async () => {
  // The default is 5 ms; the attempt takes 30 ms, so only a call that sets its own longer timeout gets its answer.
  const slow = (init: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response('ok')), 30);
      init.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(init.signal?.reason);
      });
    });
  const { send } = scripted([slow]);
  const response = await resilientFetch(send, { timeoutMs: 5, retry: { ...policy, retries: 0 }, sleep: waits().sleep })(
    'https://forge.example/x',
    { timeoutMs: 60_000 },
  );
  assert.equal(response.status, 200);
});

test('the caller aborting its request throws at once and is never retried', async () => {
  const controller = new AbortController();
  const { send, calls } = scripted([
    (init) =>
      new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError')));
        controller.abort();
      }),
    200,
  ]);
  await assert.rejects(
    resilientFetch(send, { timeoutMs: 5000, retry: policy, sleep: waits().sleep })('https://forge.example/x', {
      signal: controller.signal,
    }),
    { name: 'AbortError' },
  );
  assert.equal(calls.length, 1);
});

test('a stopped caller ends a retry delay at once, not after the whole delay', async () => {
  const controller = new AbortController();
  const { send } = scripted([503, 200]);
  const pending = resilientFetch(send, {
    timeoutMs: 5000,
    retry: { retries: 1, baseDelayMs: 60_000, maxDelayMs: 60_000 },
  })('https://forge.example/x', { signal: controller.signal });
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(pending, (error: Error) => error.name === 'AbortError' || error.name === 'TimeoutError');
});

test('the retries stop after the policy count and the last answer is returned', async () => {
  const { send, calls } = scripted([503, 503, 503, 503]);
  const { delays, sleep } = waits();
  const response = await resilientFetch(send, { timeoutMs: 5000, retry: policy, sleep, random: () => 0 })(
    'https://forge.example/x',
  );
  assert.equal(response.status, 503);
  assert.equal(calls.length, 3);
  assert.equal(delays.length, 2);
});

test('a streaming body is sent once, since it cannot be sent again', async () => {
  const { send, calls } = scripted([503, 200]);
  const response = await resilientFetch(send, { timeoutMs: 5000, retry: policy, sleep: waits().sleep })(
    'https://forge.example/x',
    {
      method: 'PUT',
      body: new ReadableStream(),
      duplex: 'half',
    } as RequestInit,
  );
  assert.equal(response.status, 503);
  assert.equal(calls.length, 1);
});

test('a retry is logged by method and status, never by the address of the request', async () => {
  const { send } = scripted([503, 200]);
  const lines: string[] = [];
  await resilientFetch(send, { timeoutMs: 5000, retry: policy, sleep: waits().sleep, log: (line) => lines.push(line) })(
    'https://forge.example/secret-path-token?token=abc',
  );
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^GET answered HTTP 503, retry 1 of 2$/);
  assert.ok(!lines[0].includes('secret-path-token'));
});

test('the backoff doubles up to the maximum and keeps at least half of each step', () => {
  const low = () => 0;
  assert.equal(backoffMs(0, policy, low), 50);
  assert.equal(backoffMs(1, policy, low), 100);
  assert.equal(backoffMs(2, policy, low), 200);
  assert.equal(backoffMs(10, policy, low), 500);
  assert.ok(Math.abs(backoffMs(10, policy, () => 0.999999) - 999.9995) < 1e-9);
});

test('Retry-After reads seconds and an HTTP date, and ignores anything else', () => {
  const now = Date.parse('2026-12-17T10:00:00Z');
  assert.equal(retryAfterMs('7', now), 7000);
  assert.equal(retryAfterMs('Thu, 17 Dec 2026 10:00:05 GMT', now), 5000);
  assert.equal(retryAfterMs('Thu, 17 Dec 2026 09:00:00 GMT', now), 0);
  assert.equal(retryAfterMs('soon', now), null);
  assert.equal(retryAfterMs(null, now), null);
});

test('sleepFor resolves after its delay and rejects at once when aborted', async () => {
  await sleepFor(1);
  const controller = new AbortController();
  const pending = sleepFor(60_000, controller.signal);
  controller.abort(new Error('stop'));
  await assert.rejects(pending, /stop/);
});
