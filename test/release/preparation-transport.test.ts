import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReleasePreparationTransport, type ReleasePreparationInput } from '#src/release/preparation-transport.js';
import type { Fetch, FetchInit } from '#src/types.js';

const settings = {
  endpoint: 'https://isolated-openhands.example/',
  apiKey: 'isolated-session-credential-only',
  profile: '6535c8b7-449a-4a14-9ee5-08f40328a951',
  deploymentIsolationConfirmed: true,
};
const attemptId = 'c3d76c5e-2af0-4015-94c1-3dbc7e2aef7c';
const id = 'conversation-42';
const input: ReleasePreparationInput = {
  repository: 'Owner/test',
  source: 'a'.repeat(40),
  baseline: 'b'.repeat(40),
  version: '2.1.0-rc.1',
  changes: [
    { sha: 'a'.repeat(40), subject: 'fix: <script> use branch\n more data' },
    { sha: 'c'.repeat(40), subject: 'docs: clarify the change' },
  ],
};

test('requires a separately attested HTTPS endpoint and explicit profile/key; never probes unusable settings', () => {
  let calls = 0;
  const send: Fetch = async () => {
    calls++;
    throw new Error('test network unexpectedly used');
  };
  for (const invalid of [
    { ...settings, deploymentIsolationConfirmed: false },
    { ...settings, endpoint: 'http://isolated-openhands.example/' },
    { ...settings, endpoint: 'https://user:pass@isolated-openhands.example/' },
    { ...settings, endpoint: 'https://isolated-openhands.example/api/' },
    { ...settings, endpoint: 'https://isolated-openhands.example/?use=worker' },
    { ...settings, endpoint: 'invalid' },
    { ...settings, apiKey: 'untrusted\ntest-session-key-long-enough' },
    { ...settings, apiKey: 'key' },
    { ...settings, profile: '' },
  ]) {
    assert.equal(createReleasePreparationTransport(invalid, send), null);
  }
  assert.equal(calls, 0);
});

function fixture(mutate?: (draft: Record<string, unknown>, events: Record<string, unknown>) => unknown) {
  const calls: { url: string; method: string | undefined; body: Record<string, unknown> | null; init: RequestInit }[] =
    [];
  let scope: Record<string, unknown> = {};
  let state = 'running';
  let conversation = id;
  const transport = createReleasePreparationTransport(settings, async (target, init = {}) => {
    const url = new URL(String(target));
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ url: url.href, method: init.method, body, init });
    if (init.method === 'POST') {
      scope = JSON.parse(body.initial_message.content[0].text.split('\n').at(-1));
      return Response.json({ id });
    }
    if (!url.search) return Response.json({ id: conversation, execution_status: state });
    const draft: Record<string, unknown> = {
      status: 'prepared',
      scopeDigest: scope.scopeDigest,
      source: input.source,
      baseline: input.baseline,
      version: input.version,
      changes: [
        { sha: input.changes[0].sha, disposition: 'fixed', summary: 'Correct the branch choice.' },
        { sha: input.changes[1].sha, disposition: 'skip', summary: 'Documentation only.' },
      ],
    };
    const defaultEvents = (answer: unknown) => ({
      items: [
        { kind: 'MessageEvent', source: 'user', llm_message: { role: 'user' } },
        { kind: 'ConversationStateUpdateEvent' },
        {
          kind: 'MessageEvent',
          source: 'agent',
          llm_message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify(answer) }] },
        },
        { kind: 'ActionEvent', source: 'agent', action: { kind: 'FinishAction' } },
      ],
      next_page_id: null,
    });
    const events = defaultEvents(draft);
    return Response.json(mutate?.(draft, events) ?? events);
  });
  assert.ok(transport);
  return {
    transport,
    calls,
    scope: () => scope,
    finish: () => {
      state = 'finished';
    },
    move: () => {
      state = 'finished';
      conversation = 'wrong-conversation';
    },
  };
}

test('sends one scoped text-only POST then polls the exact conversation for a structured draft', async () => {
  const f = fixture();
  const extraInput = {
    ...input,
    changes: input.changes.map((change) => ({ ...change, body: 'private commit body' })),
    AGENT_SECRETS: 'private agent credentials',
    forgeToken: 'private forge token',
    checkout: 'https://forge-user:git-token@git.example/release',
  };
  assert.deepEqual(await f.transport.start(extraInput, attemptId), { status: 'started', conversationId: id });
  assert.equal(f.calls[0].url, 'https://isolated-openhands.example/api/conversations');
  assert.equal(new Headers(f.calls[0].init.headers).get('X-Session-API-Key'), settings.apiKey);
  assert.equal(f.calls[0].init.redirect, 'error');
  assert.equal((f.calls[0].init as FetchInit).timeoutMs, 10_000);
  const body = f.calls[0].body;
  assert.ok(body);
  assert.deepEqual(Object.keys(body).sort(), [
    'agent_profile_id',
    'initial_message',
    'max_iterations',
    'secrets',
    'tags',
    'workspace',
  ]);
  assert.equal(body.agent_profile_id, settings.profile);
  assert.equal(body.max_iterations, 8);
  assert.deepEqual(body.secrets, {});
  assert.deepEqual(body.tags, { source: 'forgehands', release_preparation: 'text-only', release_attempt: attemptId });
  assert.deepEqual(Object.keys(body.workspace as Record<string, unknown>), ['working_dir']);
  assert.match(
    String((body.workspace as Record<string, unknown>).working_dir),
    /^\/tmp\/forgehands-release-preparation-[a-f0-9-]{36}$/,
  );
  assert.doesNotMatch(
    JSON.stringify(body),
    /private (agent|forge|commit)|git-token|isolated-session-credential|AGENT_SECRETS|<script>/,
  );
  assert.deepEqual(Object.keys(f.scope()).sort(), [
    'baseline',
    'changes',
    'repository',
    'scopeDigest',
    'source',
    'version',
  ]);
  assert.deepEqual(f.scope().changes, [
    { sha: input.changes[0].sha, subject: 'fix: script use branch more data' },
    { sha: input.changes[1].sha, subject: input.changes[1].subject },
  ]);

  assert.deepEqual(await f.transport.poll(id, input), { status: 'pending' });
  assert.equal(f.calls.length, 2);
  f.finish();
  const result = await f.transport.poll(id, input);
  assert.equal(result.status, 'prepared');
  if (result.status !== 'prepared') return;
  assert.equal(result.draft.source, input.source);
  assert.equal(result.draft.scopeDigest, f.scope().scopeDigest);
  assert.deepEqual(
    result.draft.changes.map(({ sha }) => sha),
    input.changes.map(({ sha }) => sha),
  );
  assert.deepEqual(
    f.calls.map(({ method }) => method),
    ['POST', 'GET', 'GET', 'GET'],
  );
  assert.equal(
    f.calls[3].url,
    'https://isolated-openhands.example/api/conversations/' + id + '/events/search?limit=40&sort_order=TIMESTAMP_ASC',
  );
});

test('rejects invalid IDs, coordinates, versions and oversized or duplicate inputs before any transport call', async () => {
  const f = fixture();
  for (const invalid of [
    { ...input, repository: 'owner/../target' },
    { ...input, source: input.baseline },
    { ...input, baseline: '0'.repeat(40) },
    { ...input, version: 'latest' },
    { ...input, changes: [input.changes[0], input.changes[0]] },
    { ...input, changes: [] },
    { ...input, changes: [{ ...input.changes[0], subject: 'z'.repeat(513) }] },
    { ...input, changes: Array.from({ length: 61 }, () => input.changes[0]) },
  ]) {
    assert.deepEqual(await f.transport.start(invalid, attemptId), { status: 'invalid_input' });
  }
  assert.deepEqual(await f.transport.start(input, 'unsafe-workdir/../../'), { status: 'invalid_input' });
  assert.deepEqual(await f.transport.poll('invalid/../id', input), { status: 'invalid_result' });
  assert.equal(f.calls.length, 0);
  f.move();
  assert.deepEqual(await f.transport.poll(id, input), { status: 'invalid_result' });
  assert.equal(f.calls.length, 1, 'state is verified before reading any output');
});

function assistantAnswer(output: unknown) {
  return {
    kind: 'MessageEvent',
    source: 'agent',
    llm_message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify(output) }] },
  };
}

test('withholds output with wrong scope, injected changes, tool activity or an incomplete event page', async () => {
  for (const mutate of [
    (draft: Record<string, unknown>) => ({ items: [assistantAnswer({ ...draft, scopeDigest: 'wrong' })] }),
    (draft: Record<string, unknown>) => ({ items: [assistantAnswer({ ...draft, source: input.baseline })] }),
    (draft: Record<string, unknown>) => ({ items: [assistantAnswer({ ...draft, commands: ['push'] })] }),
    (draft: Record<string, unknown>) => ({
      items: [
        assistantAnswer({
          ...draft,
          changes: [{ sha: input.changes[1].sha, disposition: 'fixed', summary: 'incomplete' }],
        }),
      ],
    }),
    (draft: Record<string, unknown>) => ({
      items: [
        assistantAnswer({
          ...draft,
          changes: input.changes.map((c) => ({
            sha: c.sha,
            disposition: 'fixed',
            summary: 'Read https://evil.example',
          })),
        }),
      ],
    }),
    (draft: Record<string, unknown>) => ({
      items: [{ kind: 'ActionEvent', action: { kind: 'TerminalAction' } }, assistantAnswer(draft)],
    }),
    (draft: Record<string, unknown>) => ({ items: [assistantAnswer(draft)], next_page_id: 'remaining' }),
    (draft: Record<string, unknown>) => ({ items: [assistantAnswer(draft), assistantAnswer(draft)] }),
  ]) {
    const f = fixture(mutate);
    await f.transport.start(input, attemptId);
    f.finish();
    assert.deepEqual(await f.transport.poll(id, input), { status: 'invalid_result' });
  }
});

test('neither a lost response nor an oversized response triggers a second start request', async () => {
  for (const reply of [
    () => {
      throw new Error('contains private remote details');
    },
    () => new Response('f'.repeat(65 * 1024)),
    () => Response.json({ id: '../wrong' }),
  ]) {
    let calls = 0;
    const transport = createReleasePreparationTransport(settings, async () => {
      calls++;
      return reply();
    });
    assert.ok(transport);
    assert.deepEqual(await transport.start(input, attemptId), { status: 'unconfirmed' });
    assert.equal(calls, 1);
  }
});
