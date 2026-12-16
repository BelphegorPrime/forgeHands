// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// Comment mode: an approval needs a review comment with a verdict.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildPrompt } from '#src/agent/prompt.js';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import { prKey } from '#src/utils/keys.js';
import {
  API,
  approvedEvent,
  blockRoutes,
  buildCiWithHead,
  ciEvent,
  commentsOf,
  commentsRoute,
  ctx,
  env,
  event,
  fakeApi,
  fakeForgejo,
  finishAll,
  goodRoutes,
  mergerFor,
  quiet,
  sensitiveRoutes,
  starts,
  VERDICT_OK,
  verdict,
  withCi,
  withMerge,
} from './helpers/direct.ts';

test('an approval without a review comment is not trusted: nothing is merged, the label comes off, the human is called', async () => {
  const { merger, forgejo } = await mergerFor(goodRoutes({ ...commentsRoute([]), ...blockRoutes }), {
    HUMAN_LOGIN: 'marcel',
  });
  assert.equal(await merger.handle(approvedEvent()), 'no_valid_review');
  assert.deepEqual(forgejo.wrote(), [
    'DELETE /issues/34/labels/5',
    'POST /issues/34/comments',
    'POST /issues/34/labels',
  ]);
  const text = commentsOf(forgejo)[0];
  assert.match(
    text,
    /^@marcel ForgeHands: the label ai:approved was set, but there is no review comment for commit cafe0000 that starts with "Verdict: OK"/,
  );
  assert.match(text, /The approval is not trusted and was taken off/);
  assert.ok(!forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('an approval label that arrives before the verdict comment is checked again after the grace time, not taken off at once', async () => {
  const timers = [];
  const later = (run, ms) => timers.push({ run, ms });
  const routes = goodRoutes({ ...commentsRoute([]), ...blockRoutes });
  const waiting = await mergerFor(routes, { APPROVAL_GRACE_SECONDS: '90', HUMAN_LOGIN: 'marcel' }, later);
  assert.equal(await waiting.merger.handle(approvedEvent()), 'awaiting_review');
  assert.deepEqual(waiting.forgejo.wrote(), [], 'nothing is touched while waiting');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 90000);
  // The verdict arrived meanwhile: the second look merges.
  const merged = await mergerFor(
    goodRoutes(commentsRoute([verdict(VERDICT_OK, '2026-11-15T11:00:00Z')])),
    { APPROVAL_GRACE_SECONDS: '90' },
    later,
  );
  assert.equal(await merged.merger.handle(approvedEvent(), true), 'merged');
  // Still no verdict at the second look: the approval is taken off as before, and there is no third wait.
  const still = await mergerFor(routes, { APPROVAL_GRACE_SECONDS: '90', HUMAN_LOGIN: 'marcel' }, later);
  assert.equal(await still.merger.handle(approvedEvent(), true), 'no_valid_review');
  assert.equal(timers.length, 1);
  assert.throws(() => loadConfig(env(withMerge({ APPROVAL_GRACE_SECONDS: '-1' }))), /APPROVAL_GRACE_SECONDS/);
});

test('the hand-over names why a human is needed (MERGE_POLICY reasons) and waits for a security review still under way', async () => {
  const policy = JSON.stringify({
    'owner/hello': { deny: ['compose.yaml', '.github/**'], reasons: { 'compose.yaml': 'it deploys the stack' } },
  });
  const routes = goodRoutes({
    ['GET ' + API + '/pulls/34/files']: [{ filename: 'compose.yaml' }, { filename: '.github/workflows/a.yaml' }],
  });
  const { merger, forgejo } = await mergerFor(routes, { MERGE_POLICY: policy, HUMAN_LOGIN: 'marcel' });
  assert.equal(await merger.handle(approvedEvent()), 'protected_paths');
  const text = commentsOf(forgejo).at(-1);
  assert.match(text, /- `compose\.yaml`: it deploys the stack \(compose\.yaml\)/);
  assert.match(text, /- `\.github\/\*\*` \(\.github\/workflows\/a\.yaml\)/);
  const waiting = await mergerFor(routes, { MERGE_POLICY: policy, LABEL_ROUTES: sensitiveRoutes() });
  waiting.merger.securityPending = () => true;
  assert.equal(await waiting.merger.handle(approvedEvent()), 'awaiting_security_review');
  assert.ok(
    !waiting.forgejo.wrote().includes('POST /issues/34/comments'),
    'no hand-over while the security review runs',
  );
  waiting.merger.securityPending = () => false;
  assert.equal(await waiting.merger.handle(approvedEvent()), 'protected_paths');
  assert.match(commentsOf(waiting.forgejo).at(-1), /There is no security review of this commit yet\./);
  for (const bad of [
    { deny: ['a'], reasons: { b: 'x' } },
    { deny: ['a'], reasons: { a: '' } },
    { deny: ['a'], reasons: ['x'] },
  ]) {
    assert.throws(
      () => loadConfig(env(withMerge({ MERGE_POLICY: JSON.stringify({ 'owner/hello': bad }) }))),
      /reasons of owner\/hello/,
    );
  }
});

test('what does not count as a review: too short, no verdict line, a verdict deep in the text, older than the commit', async () => {
  const cases = {
    'too short': [verdict('## Verdict: OK looks fine')],
    'no verdict line': [verdict('The change looks good to me and I checked it. '.repeat(12))],
    'verdict beyond the first 300 characters': [verdict('x'.repeat(320) + ' Verdict: OK ' + 'e'.repeat(60))],
    'older than the commit': [verdict(VERDICT_OK, '2026-11-15T09:00:00Z')],
    'another word': [verdict('## Verdict: maybe\n' + 'evidence '.repeat(50))],
  };
  for (const [name, comments] of Object.entries(cases)) {
    const { merger, forgejo } = await mergerFor(goodRoutes({ ...commentsRoute(comments), ...blockRoutes }));
    assert.equal(await merger.handle(approvedEvent()), 'no_valid_review', name);
    assert.ok(!forgejo.wrote().includes('POST /pulls/34/merge'), name);
  }
});

test('a NOT OK review, also when it is the latest after an OK, stops the merge; a later OK lets it through', async () => {
  const notOk = '## Verdict: NOT OK\n' + 'evidence at src/a.mjs line 3 and the failing command. '.repeat(8);
  const stopped = await mergerFor(
    goodRoutes({
      ...commentsRoute([verdict(VERDICT_OK, '2026-11-15T11:00:00Z'), verdict(notOk, '2026-11-15T11:30:00Z')]),
      ...blockRoutes,
    }),
    { HUMAN_LOGIN: 'marcel' },
  );
  assert.equal(await stopped.merger.handle(approvedEvent()), 'no_valid_review');
  assert.match(commentsOf(stopped.forgejo)[0], /says NOT OK/);
  const fixed = await mergerFor(
    goodRoutes(commentsRoute([verdict(notOk, '2026-11-15T11:00:00Z'), verdict(VERDICT_OK, '2026-11-15T11:30:00Z')])),
  );
  assert.equal(await fixed.merger.handle(approvedEvent()), 'merged');
});

test('a real review comment lets the merge through; the reviewer or a human may have written it; a markdown heading and bold are fine', async () => {
  for (const body of [
    VERDICT_OK,
    '**Verdict: OK**\n' + 'evidence '.repeat(50),
    'verdict: ok - ' + 'evidence '.repeat(50),
  ]) {
    const { merger } = await mergerFor(goodRoutes(commentsRoute([verdict(body, '2026-11-15T11:00:00Z', 'marcel')])));
    assert.equal(await merger.handle(approvedEvent()), 'merged');
  }
});

test('MIN_REVIEW_CHARS is configurable; an unreadable commit time counts every review comment; a failing read is a failed merge, not a pass', async () => {
  const short = '## Verdict: OK\n' + 'e'.repeat(120);
  const strict = await mergerFor(goodRoutes({ ...commentsRoute([verdict(short)]), ...blockRoutes }), {
    MIN_REVIEW_CHARS: '500',
  });
  assert.equal(await strict.merger.handle(approvedEvent()), 'no_valid_review');
  const lenient = await mergerFor(goodRoutes(commentsRoute([verdict(short)])), { MIN_REVIEW_CHARS: '100' });
  assert.equal(await lenient.merger.handle(approvedEvent()), 'merged');
  const noTime = await mergerFor(
    goodRoutes({
      ['GET ' + API + '/git/commits/cafe0000cafe']: undefined,
      ...commentsRoute([verdict(VERDICT_OK, '2026-01-01T00:00:00Z')]),
    }),
  );
  assert.equal(await noTime.merger.handle(approvedEvent()), 'merged');
  const failing = await mergerFor(goodRoutes({ ['GET ' + API + '/issues/34/comments']: undefined }));
  assert.equal(await failing.merger.handle(approvedEvent()), 'merge_failed');
  assert.ok(!failing.forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.throws(() => loadConfig(env(withMerge({ MIN_REVIEW_CHARS: '0' }))), /MIN_REVIEW_CHARS/);
});

test('the review prompt asks for the verdict line and for reading each output before judging', () => {
  const text = buildPrompt(ciEvent('success'), loadConfig(env(withCi())));
  assert.match(text, /BEGINS with the line `## Verdict: OK` or `## Verdict: NOT OK`/);
  for (const marker of [
    'Ticket fault: <reason>',
    'Corrected ticket: <proposed replacement text>',
    'Blocking finding: <repo-relative path> | <short stable title>',
  ]) {
    assert.ok(text.includes(marker), `missing review evidence marker: ${marker}`);
  }
  assert.match(text, /Do not send the commands of several steps in one turn/);
  assert.match(text, /Also check against reality/);
  assert.match(text, /a test with a fake proves nothing/);
  assert.match(text, /character by character/);
});

const previousHead = 'a'.repeat(40);
const laterHead = 'b'.repeat(40);
const firstHead = 'c'.repeat(40);
const blockers = ['Blocking finding: ./src/a.ts | Original title', 'Blocking finding: src/b.ts | Second title'];
const legacyFinding = 'Blocking finding: src/legacy.ts | Legacy title';
const legacyKeys = [
  'broken JSON',
  '["missing title"]',
  '["", "empty file"]',
  '[1, "not a file"]',
  '["src/legacy.ts", "Legacy title"]',
];

async function startCommentReview(head, snapshot, fail = false) {
  const { dispatcher, jobs } = await buildCiWithHead(head);
  const event = ciEvent('success', { sha: head });
  const key = prKey(event.repository.full_name, event.pull_request.number);
  if (snapshot) {
    jobs.reviewRounds.set(key, {
      at: ctx.clock,
      seen: ['comment:1'],
      previous: { id: 'comment:1', source: 'comment', fingerprint: 'accepted', keys: [], ...snapshot },
    });
  }
  const index = starts().length;
  assert.equal((await dispatcher.enqueue(event, { wake: false })).status, 'queued');
  ctx.failStarts = fail;
  await dispatcher.tick();
  ctx.failStarts = false;
  const start = starts()[index];
  assert.ok(start, 'the scheduler sent a conversation start');
  return { text: start.body.initial_message.content[0].text, jobs, key };
}

function assertFullReview(text) {
  assert.match(text, /Read the diff \(GET /);
  assert.match(text, /Find and report every blocking finding in this pass/);
  assert.doesNotMatch(text, /For each prior blocker|git diff [0-9a-f]+\.\./);
}

function assertIncrementalReview(text, baseline, findings) {
  assert.ok(text.includes(`git diff ${previousHead}..${laterHead}`));
  assert.ok(text.includes(`git diff ${baseline}..${laterHead}`));
  assert.match(text, /For each prior blocker below, report fixed or not fixed with evidence/);
  assert.match(text, /unchanged code since round 1 as FOLLOW-UP unless they are regressions or security problems/);
  assert.doesNotMatch(text, /Read the diff \(GET /);
  for (const finding of findings) {
    assert.ok(text.includes(`<<<UNTRUSTED_ISSUE_TEXT\n${finding}\nUNTRUSTED_ISSUE_TEXT>>>`));
  }
}

test('comment verdict acceptance changes the next CI review from full to incremental scope', async () => {
  const pr = { ...goodRoutes()['GET ' + API + '/pulls/34'], labels: [] };
  pr.head.sha = previousHead;
  const comments = [];
  const forge = fakeForgejo(
    goodRoutes({
      ['GET /api/v1/user']: { login: 'openhands' },
      ['GET ' + API + '/pulls/34']: pr,
      ['GET ' + API + '/issues/34/comments']: comments,
      ['GET ' + API + '/git/commits/' + previousHead]: { created: '2026-11-15T10:00:00Z' },
      ...Object.fromEntries(
        [previousHead, laterHead].map((head) => [
          'GET ' + API + '/commits/' + head + '/status',
          { state: 'success', total_count: 1 },
        ]),
      ),
    }),
  );
  const config = loadConfig(env(withCi({ VERDICT_SOURCE: 'comment', ALLOWED_SENDERS: 'reviewer,marcel' })));
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'), quiet);
  const api = fakeApi();
  const dispatcher = createDispatcher(
    config,
    jobs,
    (url, request) => (String(url).startsWith('https://forge.example/') ? forge.send(url, request) : api(url, request)),
    quiet,
    () => ctx.clock,
  );
  const start = async (head) => {
    const index = starts().length;
    assert.equal((await dispatcher.enqueue(ciEvent('success', { sha: head }), { wake: false })).status, 'queued');
    await dispatcher.tick();
    assert.ok(starts()[index], 'the scheduler sent a conversation start');
    return starts()[index].body.initial_message.content[0].text;
  };
  assertFullReview(await start(previousHead));
  await finishAll(dispatcher, jobs);
  comments.push({
    ...verdict('## Verdict: NOT OK\n' + VERDICT_OK.slice(16) + '\n' + blockers.join('\n'), undefined, 'reviewer'),
    id: 1,
  });
  assert.equal(
    (
      await dispatcher.enqueue(
        event('ai:changes', 26, {
          type: 'pull_request.labeled',
          pull_request: { number: 34, head_ref: 'ai/issue-26' },
          sender: { login: 'reviewer' },
        }),
        { wake: false },
      )
    ).status,
    'queued',
  );
  const accepted = jobs.reviewRounds.get(prKey('owner/hello', 34)).previous;
  assert.equal(accepted.head, previousHead);
  assert.deepEqual(accepted.blockingFindings, blockers);
  await dispatcher.tick();
  await finishAll(dispatcher, jobs);
  pr.head.sha = laterHead;
  assertIncrementalReview(await start(laterHead), previousHead, blockers);
});

test('legacy accepted review skips malformed keys and uses the previous head as baseline', async () => {
  const { text } = await startCommentReview(laterHead, { head: previousHead, keys: legacyKeys });
  assertIncrementalReview(text, previousHead, [legacyFinding]);
  assert.doesNotMatch(text, /broken JSON|missing title|empty file|not a file/);
});

test('explicitly empty accepted blockers override legacy keys', async () => {
  const { text } = await startCommentReview(laterHead, { head: previousHead, keys: legacyKeys, blockingFindings: [] });
  assertIncrementalReview(text, previousHead, []);
  assert.ok(!text.includes(legacyFinding));
});

for (const [name, head, snapshot] of [
  ['accepted head matches', laterHead, { head: laterHead.toUpperCase() }],
  ['current head is invalid', 'abc123', { head: previousHead }],
  ['previous head is invalid', laterHead, { head: 'bad-sha' }],
  ['supplied baseline is invalid', laterHead, { head: previousHead, firstHead: 'bad-sha' }],
]) {
  test(`comment review uses full scope when ${name}`, async () => {
    assertFullReview((await startCommentReview(head, snapshot)).text);
  });
}

test('retry after a scheduler restart still uses the accepted snapshot for the later head', async () => {
  const { text, jobs, key } = await startCommentReview(
    laterHead,
    { head: previousHead, firstHead, blockingFindings: blockers },
    true,
  );
  assertIncrementalReview(text, firstHead, blockers);
  const queued = jobs.list('queued')[0];
  assert.equal(queued.attempts, 1);
  await jobs.persist(ctx.clock);
  const restarted = await buildCiWithHead(laterHead);
  assert.equal(restarted.jobs.reviewRounds.get(key).previous.head, previousHead);
  ctx.clock = queued.next_try + 1;
  const index = starts().length;
  await restarted.dispatcher.tick();
  const retry = starts()[index];
  assert.ok(retry, 'the restarted scheduler sent the retry');
  assertIncrementalReview(retry.body.initial_message.content[0].text, firstHead, blockers);
});
