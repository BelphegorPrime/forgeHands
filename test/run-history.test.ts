import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDigest, historyRepositoryDir, type RunHistorySnapshot } from '../src/agent/run-history.ts';

const run: RunHistorySnapshot = {
  repository: 'marcel/forgeHands',
  issue: 510,
  pr: 601,
  label: 'ai:ready',
  kind: 'worker',
  tier: 'smart',
  started: 0,
  finished: 1_000,
  result: 'finished',
  conversationId: 'run-example',
};

const content = (text: string) => [{ type: 'text', text }];
const message = (text: string, source = 'agent', role = 'assistant') => ({
  kind: 'MessageEvent',
  source,
  llm_message: { role, content: content(text), reasoning_content: 'private reasoning' },
});
const command = (id: string, text: string) => ({
  kind: 'ActionEvent',
  id,
  source: 'agent',
  tool_name: 'terminal',
  tool_call_id: 'call-' + id,
  action: { kind: 'TerminalAction', command: text, is_input: false },
});
const observation = (id: string, exit_code: number | null, output = '') => ({
  kind: 'ObservationEvent',
  source: 'environment',
  action_id: id,
  tool_name: 'terminal',
  tool_call_id: 'call-' + id,
  observation: {
    kind: 'TerminalObservation',
    exit_code,
    metadata: { exit_code: exit_code ?? -1 },
    content: content(output),
  },
});
const sha = '0123456789abcdef0123456789abcdef01234567';

// Sanitized terminal envelopes from the SDK's tests/sdk/conversation/goal/fixtures/events.jsonl;
// synthetic message/edit/error rows and push output cover the remaining SDK shapes.
const firstId = 'e54cbba2-3be2-4494-aa13-83af6044c5a7';
const secondId = '1eb65bb3-22e7-473f-855c-2dcf26ae8e08';
const recorded = (call: string, timestamp: string) => ({ tool_call_id: `chatcmpl-tool-${call}`, timestamp });
const fixture = [
  {
    ...observation(secondId, 1, 'tool output must stay private'),
    ...recorded('9fa678118a57807d', '2026-06-16T05:40:01.175476'),
  },
  { ...command(secondId, 'npm test'), ...recorded('9fa678118a57807d', '2026-06-16T05:40:00.385957') },
  { ...command(firstId, 'npm ci'), ...recorded('9d0341c7a033ae28', '2026-06-16T05:39:48.701247') },
  { ...observation(firstId, null), ...recorded('9d0341c7a033ae28', '2026-06-16T05:39:49.105230') },
  { ...observation('test', 0), action_id: undefined },
  command('test', 'npm run typecheck'),
  { ...observation('lint', 0), action_id: undefined, parent_id: 'lint', tool_call_id: undefined },
  command('lint', 'git diff --check'),
  { kind: 'ActionEvent', action: { kind: 'FileEditAction', path: '/workspace/project/src/a.ts' } },
  {
    kind: 'ActionEvent',
    action: {
      kind: 'FileEditorAction',
      command: 'str_replace',
      path: '/workspace/project/src/b.ts',
      new_str: 'private patch',
    },
  },
  {
    kind: 'ActionEvent',
    action: { kind: 'FileEditorAction', command: 'view', path: '/workspace/project/src/read-only.ts' },
  },
  command('push-ok', 'git push origin HEAD'),
  observation(
    'push-ok',
    0,
    `To https://forge.example.invalid/team/repo.git\n   1234abc..${sha}  HEAD -> ai/delivered\n`,
  ),
  command('push-fail', 'git push origin HEAD'),
  observation(
    'push-fail',
    1,
    'To https://forge.example.invalid/team/repo.git\n * [new branch]      HEAD -> ai/rejected\n',
  ),
  command('push-no-proof', 'git push origin HEAD'),
  observation('push-no-proof', 0),
  command('not-push', 'echo unrelated'),
  observation('not-push', 0, 'To https://forge.example.invalid/team/repo.git\n * [new branch]      HEAD -> ai/fake\n'),
  message('## Verdict: NOT OK\nold assistant message'),
  message('## Security review: OK'),
  message('Delivered digest.'),
  message('## Verdict: IGNORE\nlater user message', 'user', 'user'),
  { kind: 'ConversationErrorEvent', code: 'OldError', detail: 'old error detail' },
  { kind: 'ConversationErrorEvent', code: 'LatestError', detail: 'last error detail' },
];

test('renders recorded event shapes, pairs only linked observations and reports proven pushes', () => {
  const digest = buildDigest(run, fixture);
  for (const field of [
    run.repository,
    '#510',
    '#601',
    run.label,
    run.kind,
    'smart',
    '1970-01-01T00:00:00.000Z',
    '1970-01-01T00:00:01.000Z',
    run.result,
    'Delivered digest.',
    '/workspace/project/src/a.ts',
    '/workspace/project/src/b.ts',
    'ai/delivered',
    sha,
    '## Security review: OK',
    'LatestError',
    'last error detail',
  ]) {
    assert.ok(digest.includes(field), field);
  }
  assert.match(
    digest,
    /npm ci.*exit: unknown.*\n.*npm test.*exit: 1.*\n.*npm run typecheck.*exit: 0.*\n.*git diff --check.*exit: 0/,
  );
  assert.doesNotMatch(
    digest,
    /private|later user|old assistant|OldError|NOT OK|ai\/(?:rejected|fake)|read-only\.ts|forge\.example/,
  );
  assert.equal(digest.match(/ai\/delivered/g)?.length, 1);
});

test('ignores dry-run and unrelated evidence but reads a real porcelain push update', () => {
  const report = (branch: string) =>
    `To https://forge.example.invalid/team/repo.git\n*\tHEAD:refs/heads/${branch}\t[new branch]\nDone\n`;
  const digest = buildDigest(run, [
    command('actual', 'git push --porcelain origin HEAD:ai/actual'),
    observation('actual', 0, report('ai/actual')),
    command('mismatch', 'git push origin HEAD'),
    { ...observation('different', 0, report('ai/unrelated')), tool_call_id: 'call-mismatch' },
  ]);
  const push = digest.split('## Push\n')[1]?.split('## Commands')[0];
  assert.match(push ?? '', /ai\/actual/);
  assert.doesNotMatch(push ?? '', /ai\/unrelated/);

  for (const invocation of [
    'git push --dry-ru',
    'git push --dry-run',
    'git push --dry-r',
    'git push --dry-',
    'git push --dry',
    'git push --dr',
    'git push -n',
    'git push -un',
    'git push --dry\\-run',
    'git push "--dry-run"',
    "git push '--dr'",
    'git push $DRY',
    'git -c push.default=current push',
    'GIT_X=1 git push',
    'git push --porcelain origin HEAD:refs/heads/review-demo; true',
  ]) {
    const dryRun = buildDigest(run, [
      command(
        'dry',
        invocation.includes('review-demo')
          ? invocation
          : `${invocation} --porcelain origin HEAD:refs/heads/review-demo`,
      ),
      observation('dry', 0, report('review-demo')),
    ]);
    assert.doesNotMatch(dryRun, /^## Push$/m, invocation);
  }
});

test('retains only the last 30 commands and caps each at 200 Unicode characters', () => {
  const actions = Array.from({ length: 32 }, (_, i) => command(String(i), `Check-${String(i).padStart(2, '0')}`));
  actions.push(command('long', '⭐'.repeat(199) + '🌱OVER'));
  const digest = buildDigest(run, actions);
  assert.equal(digest.match(/exit: unknown/g)?.length, 30);
  assert.doesNotMatch(digest, /Check-0[012]|OVER/);
  assert.ok(digest.includes('⭐'.repeat(199) + '🌱'));
  assert.ok(digest.indexOf('Check-03') < digest.indexOf('Check-31'));
});

test('redacts fields before truncating, preserves SHAs and caps UTF-8 without broken characters', () => {
  const secret = '(keep.this/private!?)';
  const opaque = 'azAZ89_-'.repeat(5);
  const final = `password=sample-pass token=sample-token ${opaque} ${sha}\n`;
  const digest = buildDigest(
    run,
    [
      ...Array.from({ length: 30 }, (_, i) => command(String(i), '🦊'.repeat(197) + secret)),
      message(final + '🧪'.repeat(600) + secret + 'TOO LONG'),
      { kind: 'ConversationErrorEvent', code: 'Err', detail: `bad ${secret}` },
    ],
    [secret],
  );
  assert.doesNotMatch(digest, /keep\.this|sample-pass|sample-token|TOO LONG|\ufffd/);
  assert.ok(!digest.includes(opaque));
  assert.ok(digest.includes(sha));
  assert.match(digest, /password=\[redacted\] token=\[redacted\]/);
  const finalText = /\n\n## Final message\n\n([\s\S]*?)(?=\n\n## |$)/.exec(digest)?.[1]?.replace(/^    /gm, '') ?? '';
  assert.ok(Buffer.byteLength(finalText) > 2_040 && Buffer.byteLength(finalText) <= 2_048);
  assert.ok(Buffer.byteLength(digest) > 7_000 && Buffer.byteLength(digest) <= 8_192);
  assert.equal(Buffer.from(digest).toString('utf8'), digest);

  const cutoff = buildDigest(
    run,
    [message('x '.repeat(1_023) + secret), command('cutoff', 'x '.repeat(99) + secret)],
    [secret],
  );
  assert.ok(!cutoff.includes('(k'));
});

test('empty or malformed events yield only the metadata header', () => {
  const minimal = { ...run, pr: undefined, started: undefined, tier: undefined, conversationId: undefined };
  const header = buildDigest(minimal, []);
  assert.match(header, /marcel\/forgeHands/);
  assert.doesNotMatch(header, /## |#601|1970-01-01T00:00:00\.000Z|undefined/);
  assert.equal(
    buildDigest(minimal, [
      null,
      [],
      42,
      'event',
      { kind: 'MessageEvent' },
      message('spoof', 'user'),
      { kind: 'ActionEvent', action: { kind: 'TerminalAction', command: {} } },
      { kind: 'ConversationErrorEvent', detail: 42 },
      { kind: 'UnknownAction', command: 'not a command' },
    ]),
    header,
  );
});

test('redacts multiline secrets before extracting the latest source verdict', () => {
  const secret = 'alpha-123\nomega-456';
  const digest = buildDigest(
    run,
    [
      message(`## Verdict: old\ncontext ${secret}\n## Verdict: ${secret}\nfollow-up`),
      message(`final summary: ${secret}`),
    ],
    [secret],
  );
  assert.doesNotMatch(digest, /alpha-123|omega-456/);
  assert.match(digest, /\n## Final message\n\n    final summary: \[redacted\]/);
  assert.match(digest, /\n## Review\n\n    ## Verdict: \[redacted\](?:\n|$)/);
});

test('one repository gets one history directory whatever the casing of its name', () => {
  assert.equal(historyRepositoryDir('Marcel/forgeHands'), 'marcel__forgehands');
  assert.equal(historyRepositoryDir('marcel/forgehands'), historyRepositoryDir('MARCEL/FORGEHANDS'));
});

test('the conversation ID stays readable in the digest, both as hex and as a UUID', () => {
  const hex = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const uuid = '3f2c1a9e-7b4d-4e8a-9c1f-2a6b5d8e0f12';
  assert.match(buildDigest({ ...run, conversationId: hex }, []), new RegExp('^ *Conversation: ' + hex + '$', 'm'));
  assert.match(buildDigest({ ...run, conversationId: uuid }, []), new RegExp('^ *Conversation: ' + uuid + '$', 'm'));
});

test('a conversation ID that is not a plain identifier is still redacted', () => {
  const digest = buildDigest({ ...run, conversationId: 'id token=sample-token-value' }, []);
  assert.doesNotMatch(digest, /sample-token-value/);
});
