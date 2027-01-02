// @ts-nocheck -- fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The contract of the execution port: the OpenHands adapter over a fake fetch and the in-memory fake must give the same outcomes for the same
// scripted answers, and the adapter must send exactly the requests the dispatcher sent before the port existed.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Nudger } from '#src/agent/nudge.js';
import { createOpenHandsApi, createOpenHandsBackend } from '#src/agent/openhands.js';
import { DryLog } from '#src/dry.js';
import { FakeExecutionBackend } from './helpers/execution-backend.ts';

const ORIGIN = 'http://openhands:8000';
const config = {
  apiUrl: ORIGIN,
  apiKey: 'k'.repeat(24),
  timeoutMs: 5000,
  dryRun: false,
  dryRunRepos: new Set(),
};

// Maps a request of the adapter to the operation the script names it by.
function operationOf(method, path) {
  if (method === 'POST' && path === '/api/conversations') return 'start';
  if (method === 'GET' && /^\/api\/conversations\/[^/]+$/.test(path)) return 'read';
  if (method === 'POST' && /\/events$/.test(path)) return 'sendMessage';
  if (method === 'GET' && /\/events\/search\?/.test(path)) return 'searchEvents';
  if (method === 'GET' && /\/events\/count\?kind=ActionEvent$/.test(path)) return 'countActions';
  if (method === 'PATCH' && /^\/api\/conversations\/[^/]+$/.test(path)) return 'setTags';
  if (method === 'DELETE' && /^\/api\/conversations\/[^/]+$/.test(path)) return 'delete';
  throw new Error('unexpected request ' + method + ' ' + path);
}

// The OpenHands adapter over a fake fetch. The fetch answers from its own conversation table and the scripted behaviours.
function adapterHarness({ dryRun = false, dryRunRepos } = {}) {
  const requests = [];
  const conversations = new Map();
  const scripted = new Map();
  let created = 0;
  const send = async (url, init) => {
    const path = url.slice(ORIGIN.length);
    const op = operationOf(init.method, path);
    requests.push({
      url,
      method: init.method,
      headers: init.headers,
      body: init.body,
      timeoutMs: init.timeoutMs,
      redirect: init.redirect,
    });
    const behaviour = scripted.get(op)?.shift() ?? 'ok';
    const json = (status, body) => new Response(JSON.stringify(body), { status });
    if (behaviour === 'timeout' || behaviour === 'lost') {
      if (behaviour === 'lost') conversations.set('conv-' + ++created, { execution_status: 'queued', tags: undefined });
      throw new Error('request timed out');
    }
    if (behaviour === 'rate_limited') return json(429, {});
    if (behaviour === 'refused') return json(409, {});
    if (behaviour === 'missing') return json(404, {});
    if (behaviour === 'malformed') return json(200, {});
    switch (op) {
      case 'start': {
        const id = 'conv-' + ++created;
        conversations.set(id, { execution_status: 'queued', tags: undefined });
        return json(200, { id });
      }
      case 'read': {
        const id = decodeURIComponent(path.slice('/api/conversations/'.length));
        const state = conversations.get(id);
        return state ? json(200, state) : json(404, {});
      }
      case 'searchEvents':
        return json(200, { items: [{ kind: 'MessageEvent' }] });
      case 'countActions':
        return json(200, 7);
      case 'delete':
        conversations.delete(decodeURIComponent(path.slice('/api/conversations/'.length)));
        return json(200, {});
      default:
        return json(200, {});
    }
  };
  const dry = new DryLog();
  const api = createOpenHandsApi(() => ({
    config: { ...config, dryRun, dryRunRepos: dryRunRepos ?? new Set() },
    send,
    dry,
  }));
  const backend = createOpenHandsBackend(api);
  return {
    backend,
    requests,
    conversations,
    dry,
    seed(id, state) {
      conversations.set(id, state);
    },
    next(op, behaviour) {
      scripted.set(op, [...(scripted.get(op) ?? []), behaviour]);
    },
    // The conversation records the backend holds, for the ambiguous-start check.
    count: () => conversations.size,
  };
}

// The in-memory fake, with the same seeding and scripting as the adapter harness.
function fakeHarness() {
  const backend = new FakeExecutionBackend();
  return {
    backend,
    requests: backend.calls,
    conversations: backend.conversations,
    seed(id, state) {
      backend.conversations.set(id, state);
    },
    next: (op, behaviour) => backend.next(op, behaviour),
    count: () => backend.conversations.size,
  };
}

const HARNESSES = [
  ['OpenHands adapter over a fake fetch', adapterHarness],
  ['in-memory fake backend', fakeHarness],
];

for (const [name, make] of HARNESSES) {
  describe('execution port contract: ' + name, () => {
    test('start returns the conversation id the backend gives', async () => {
      const h = make();
      const started = await h.backend.start({ agent_profile_id: 'p' }, 'owner/repo');
      assert.deepEqual(started, { ok: true, value: { id: 'conv-1' } });
      assert.equal(h.count(), 1);
    });

    test('start refused for quota is a rejection with its HTTP status', async () => {
      const h = make();
      h.next('start', 'rate_limited');
      assert.deepEqual(await h.backend.start({}, 'owner/repo'), {
        ok: false,
        failure: 'rejected',
        httpStatus: 429,
      });
      assert.equal(h.count(), 0, 'a refused start creates nothing');
    });

    test('a start answered with 404 is a rejection, not a missing conversation', async () => {
      const h = make();
      h.next('start', 'missing');
      assert.deepEqual(await h.backend.start({}, 'owner/repo'), { ok: false, failure: 'rejected', httpStatus: 404 });
      assert.equal(h.count(), 0);
    });

    test('a start answer without an id is malformed, not a conversation', async () => {
      const h = make();
      h.next('start', 'malformed');
      assert.deepEqual(await h.backend.start({}, 'owner/repo'), {
        ok: false,
        failure: 'malformed',
        httpStatus: 200,
      });
    });

    test('a start whose answer is lost throws, and the backend may already hold the conversation', async () => {
      const h = make();
      h.next('start', 'lost');
      await assert.rejects(h.backend.start({}, 'owner/repo'), /timed out/);
      assert.equal(h.count(), 1, 'the ambiguous start is visible to the caller only as a throw');
    });

    test('a timed out start throws; it is not reported as a refusal', async () => {
      const h = make();
      h.next('start', 'timeout');
      await assert.rejects(h.backend.start({}, 'owner/repo'), /timed out/);
    });

    test('read reports the run state and the labels of a conversation', async () => {
      const h = make();
      h.seed('conv-a', { status: 'running', tags: { source: 'forgehands' } });
      assert.deepEqual(await h.backend.read('conv-a'), {
        ok: true,
        value: { status: 'running', tags: { source: 'forgehands' } },
      });
    });

    test('read of an unknown conversation is missing, with status 404', async () => {
      const h = make();
      assert.deepEqual(await h.backend.read('conv-none'), { ok: false, failure: 'missing', httpStatus: 404 });
    });

    test('a status read that is rate limited is a rejection, not a state', async () => {
      const h = make();
      h.seed('conv-a', { status: 'running', tags: undefined });
      h.next('read', 'rate_limited');
      assert.deepEqual(await h.backend.read('conv-a'), { ok: false, failure: 'rejected', httpStatus: 429 });
    });

    test('a status read that times out throws, so the caller keeps its last known state', async () => {
      const h = make();
      h.seed('conv-a', { status: 'running', tags: undefined });
      h.next('read', 'timeout');
      await assert.rejects(h.backend.read('conv-a'), /timed out/);
      assert.deepEqual(await h.backend.read('conv-a'), { ok: true, value: { status: 'running', tags: undefined } });
    });

    test('a refused message is a rejection with its HTTP status; an accepted one is ok', async () => {
      const h = make();
      h.seed('conv-a', { status: 'running', tags: undefined });
      h.next('sendMessage', 'refused');
      assert.deepEqual(await h.backend.sendMessage('conv-a', 'hi', 'owner/repo'), {
        ok: false,
        failure: 'rejected',
        httpStatus: 409,
      });
      assert.deepEqual(await h.backend.sendMessage('conv-a', 'hi', 'owner/repo'), { ok: true, value: undefined });
    });

    test('searchEvents returns the page the backend answers with', async () => {
      const h = make();
      const page = await h.backend.searchEvents('conv-a', { limit: 30, order: 'TIMESTAMP_DESC' }, 'owner/repo');
      assert.equal(page.ok, true);
      assert.deepEqual(page.value.items, [{ kind: 'MessageEvent' }]);
    });

    test('countActions returns the backend count of agent actions', async () => {
      const h = make();
      const counted = await h.backend.countActions('conv-a', 'owner/repo');
      assert.deepEqual(counted, { ok: true, value: 7 });
    });

    test('setTags and delete report a missing conversation as missing', async () => {
      const h = make();
      h.next('setTags', 'missing');
      assert.deepEqual(await h.backend.setTags('conv-a', { archived: 'true' }, 'owner/repo'), {
        ok: false,
        failure: 'missing',
        httpStatus: 404,
      });
      h.next('delete', 'missing');
      assert.deepEqual(await h.backend.delete('conv-a', 'owner/repo'), {
        ok: false,
        failure: 'missing',
        httpStatus: 404,
      });
    });

    test('a conversation that is deleted is no longer read', async () => {
      const h = make();
      h.seed('conv-a', { status: 'finished', tags: undefined });
      assert.deepEqual(await h.backend.delete('conv-a', 'owner/repo'), { ok: true, value: undefined });
      assert.equal((await h.backend.read('conv-a')).failure, 'missing');
    });
  });
}

describe('OpenHands adapter requests are the ones the dispatcher always sent', () => {
  test('each operation uses the path, method, body and timeout of the pre-port call', async () => {
    const h = adapterHarness();
    h.seed('conv/1', { execution_status: 'running', tags: { a: 'b' } });
    await h.backend.start({ agent_profile_id: 'p' }, 'owner/repo', '00-trace-01');
    await h.backend.read('conv/1');
    await h.backend.sendMessage('conv/1', 'hi', 'owner/repo');
    await h.backend.searchEvents('conv/1', { limit: 30, order: 'TIMESTAMP_DESC' }, 'owner/repo');
    await h.backend.countActions('conv/1', 'owner/repo');
    await h.backend.setTags('conv/1', { a: 'b', archived: 'true' }, 'owner/repo');
    await h.backend.delete('conv/1', 'owner/repo');
    const lines = h.requests.map((r) => [r.method, r.url.slice(ORIGIN.length), r.body ?? null, r.timeoutMs]);
    assert.deepEqual(lines, [
      ['POST', '/api/conversations', '{"agent_profile_id":"p"}', 5000],
      ['GET', '/api/conversations/conv%2F1', null, 5000],
      [
        'POST',
        '/api/conversations/conv%2F1/events',
        '{"role":"user","content":[{"type":"text","text":"hi"}],"run":false}',
        5000,
      ],
      ['GET', '/api/conversations/conv%2F1/events/search?limit=30&sort_order=TIMESTAMP_DESC', null, 5000],
      ['GET', '/api/conversations/conv%2F1/events/count?kind=ActionEvent', null, 5000],
      ['PATCH', '/api/conversations/conv%2F1', '{"tags":{"a":"b","archived":"true"}}', 5000],
      ['DELETE', '/api/conversations/conv%2F1', null, 5000],
    ]);
  });

  test('the trace header goes on the conversation start only, and the key on every call', async () => {
    const h = adapterHarness();
    await h.backend.start({}, 'owner/repo', '00-trace-01');
    await h.backend.sendMessage('conv-1', 'hi', 'owner/repo');
    const [start, message] = h.requests;
    assert.equal(start.headers.traceparent, '00-trace-01');
    assert.equal(message.headers.traceparent, undefined);
    for (const request of h.requests) {
      assert.equal(request.headers['X-Session-API-Key'], config.apiKey);
      assert.equal(request.redirect, 'error');
    }
  });

  test('a write of a dry run is logged and not sent, through the same gate', async () => {
    const h = adapterHarness({ dryRun: true });
    assert.deepEqual(await h.backend.setTags('conv-1', { archived: 'true' }, 'owner/repo'), {
      ok: true,
      value: undefined,
    });
    assert.equal(h.requests.length, 0, 'the write is never sent');
    assert.equal(h.dry.writes.length, 1, 'the dry run records the write');
    assert.equal(h.conversations.size, 0);
  });

  test('a read of a dry run is still sent', async () => {
    const h = adapterHarness({ dryRun: true });
    h.seed('conv-1', { execution_status: 'finished', tags: undefined });
    assert.deepEqual(await h.backend.read('conv-1'), { ok: true, value: { status: 'finished', tags: undefined } });
  });

  test('the run state is the execution status, else the status the backend names', async () => {
    const h = adapterHarness();
    h.seed('conv-a', { execution_status: 'finished', status: 'running' });
    h.seed('conv-b', { status: 'stuck' });
    h.seed('conv-c', {});
    assert.equal((await h.backend.read('conv-a')).value.status, 'finished');
    assert.equal((await h.backend.read('conv-b')).value.status, 'stuck');
    assert.equal((await h.backend.read('conv-c')).value.status, undefined);
  });
});

describe('capability refusal: a backend without an optional operation', () => {
  test('the nudge refuses to count actions when the backend cannot count them', async () => {
    const backend = new FakeExecutionBackend(['countActions']);
    const nudger = new Nudger({
      config: {},
      jobs: {},
      logger: { error() {} },
      now: () => 0,
      backend,
      branchExists: async () => false,
      sendMessage: async () => {},
    });
    const job = { conversation_id: 'conv-a', event: { repository: { full_name: 'owner/repo' } } };
    await assert.rejects(nudger.actionCount(job), /cannot count actions/);
    assert.deepEqual(backend.calls, [], 'no request is made for an operation the backend does not have');
  });

  test('the fake without an optional operation has no such method', () => {
    assert.equal(new FakeExecutionBackend(['delete']).delete, undefined);
    assert.equal(typeof new FakeExecutionBackend().delete, 'function');
  });
});
