// @ts-nocheck -- fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOpenHandsApi } from '../src/agent/openhands.ts';
import { DryLog } from '../src/dry.ts';

const config = {
  apiUrl: 'http://openhands:8000',
  apiKey: 'k'.repeat(24),
  timeoutMs: 5000,
  dryRun: false,
  dryRunRepos: new Set(),
};

function wire() {
  const sent = [];
  const send = async (url, init) => {
    sent.push({ url, init });
    return new Response('{"ok":true}', { status: 200 });
  };
  return { sent, send };
}

test('a dry run stops OpenHands writes in the gate and sends reads', async () => {
  const { sent, send } = wire();
  const dry = new DryLog();
  const api = createOpenHandsApi(() => ({ config: { ...config, dryRun: true }, send, dry }));
  const write = await api('POST', '/api/conversations', { secret: 'do-not-log' }, 'owner/repo');
  assert.equal(write.status, 200);
  assert.equal(await write.text(), '{}');
  assert.deepEqual(sent, [], 'the write is never sent');
  await api('GET', '/api/conversations/1', undefined, 'owner/repo');
  assert.deepEqual(
    sent.map((call) => [call.url, call.init.method]),
    [['http://openhands:8000/api/conversations/1', 'GET']],
    'the read is sent',
  );
});

test('the OpenHands key is sent with every call and the trace only on the conversation start', async () => {
  const { sent, send } = wire();
  const api = createOpenHandsApi(() => ({ config, send, dry: new DryLog() }));
  await api('POST', '/api/conversations', {}, undefined, undefined, '00-trace-start-01');
  await api('POST', '/api/conversations/1/pause', undefined, undefined, undefined, '00-trace-other-01');
  assert.equal(sent[0].init.headers['X-Session-API-Key'], config.apiKey);
  assert.equal(sent[0].init.headers.traceparent, '00-trace-start-01');
  assert.equal(sent[1].init.headers.traceparent, undefined, 'no other endpoint carries the trace');
  assert.equal(sent[0].init.redirect, 'error');
});

test('the gate reads the current config and fetch, so a replaced one takes effect on the next call', async () => {
  // The release test replaces the dispatcher's fetch after construction; a captured fetch would send to the wrong wire.
  const first = wire();
  const second = wire();
  let deps = { config, send: first.send, dry: new DryLog() };
  const api = createOpenHandsApi(() => deps);
  await api('GET', '/api/conversations/1');
  deps = { ...deps, send: second.send };
  await api('GET', '/api/conversations/2');
  assert.equal(first.sent.length, 1);
  assert.equal(second.sent.length, 1);
});
