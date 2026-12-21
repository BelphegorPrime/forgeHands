// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// REVERT_RETRIES: a merged revert reopens the ticket of the original merge, quotes the cause once, and starts the worker again (or blocks it).

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { attemptOutcomes } from '#src/agent/attempt-outcomes.js';
import { buildPrompt } from '#src/agent/prompt.js';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import { isBotPull, isPullRef, pullBranch, REVERT_BRANCH } from '#src/utils/bot-rules.js';
import { redact } from '#src/utils/redact.js';
import { normalizeEvent } from '#src/webhook/events.js';

const WORKER = '22222222-2222-4222-8222-222222222222';
const REVERTER = '55555555-5555-4555-8555-555555555555';
const repo = 'owner/hello';
const API = '/api/v1/repos/owner/hello';
const quiet = { error() {} };
const MINUTE = 60000;
const SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const SHA2 = '0123456789abcdef0123456789abcdef01234567';
const PARENT = '7777777777777777777777777777777777777777'; // the first parent of every merge commit in these tests: green unless a test says otherwise
let dir;
let clock;
let world;
let openhands;
let counter = 0;
let logs;
const logger = {
  error(...args) {
    logs.push(args.join(' '));
  },
};

const env = (extra = {}) => ({
  FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
  OPENHANDS_API_URL: 'http://openhands:8000/',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  TICKET_PREFLIGHT: '0', // these tests are about other features: their tickets have no Steps, Files or Acceptance (test/ticket-preflight.test.ts)
  ALLOWED_REPOS: repo,
  RERUN_TIMEOUT_MINUTES: '0', // these tests predate the rerun (test/revert-first-parent.test.ts)
  LABEL_ROUTES: JSON.stringify({
    'ai:ready': { profile: WORKER, tier: 'free' },
    'ai:changes': { profile: WORKER, tier: 'free', on: 'pull_request' },
    'main:red': { profile: REVERTER, tier: 'free', on: 'main_red' },
  }),
  ERROR_RETRIES: '0',
  AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL',
  FORGE_TOKEN: 'tok-secret-value',
  FORGE_URL: 'https://forge.example',
  DATA_FILE: join(dir, 'deliveries.json'),
  ...extra,
});

const answer = (value) =>
  value && value.__status ? { ok: false, status: value.__status } : { ok: true, status: 200, json: async () => value };
// A fake Forgejo: the issue 26 (state and labels), pull requests by number, the closed list, commit statuses. Writes are recorded.
function freshWorld() {
  return {
    issue: {
      number: 26,
      title: 'Add the feature',
      body: 'Do the thing',
      state: 'closed',
      labels: [],
      html_url: 'https://forge.example/owner/hello/issues/26',
    },
    pulls: {},
    closed: [],
    statuses: { [PARENT]: { state: 'success', total_count: 1 } },
    writes: [],
    transportCalls: 0,
    reopenFails: false,
    commentFails: false,
  };
}
async function send(url, request) {
  world.transportCalls += 1;
  const u = new URL(url);
  if (u.host !== 'forge.example') {
    if (request.method === 'POST') {
      openhands.push(JSON.parse(request.body));
      return { ok: true, status: 201, json: async () => ({ id: 'conv-' + openhands.length }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ execution_status: 'running', metrics: null, stats: { usage_to_metrics: {} } }),
    };
  }
  const path = u.pathname.replace(API, '');
  const body = request.body ? JSON.parse(request.body) : undefined;
  if (request.method === 'POST' && path === '/issues/26/comments' && world.commentFails)
    return answer({ __status: 500 });
  if (request.method !== 'GET') world.writes.push({ method: request.method, path, body });
  if (request.method === 'GET') {
    if (path === '/pulls') return answer(world.closed);
    const one = /^\/pulls\/(\d+)$/.exec(path);
    if (one) return answer(world.pulls[one[1]] ?? { __status: 404 });
    if (/^\/git\/commits\/[0-9a-f]+$/.test(path)) return answer({ parents: [{ sha: PARENT }] });
    const status = /^\/commits\/([0-9a-f]+)\/status$/.exec(path);
    if (status) return answer(world.statuses[status[1]] || { state: 'failure', total_count: 2 });
    if (path === '/issues/26') return answer(world.issue);
    if (path === '/issues/26/dependencies' || path === '/issues/26/blocks') return answer([]);
    if (path === '/labels') return answer([{ id: 9, name: 'ai:blocked' }]);
    if (path.endsWith('/labels')) return answer([]);
  }
  if (request.method === 'PATCH' && path === '/issues/26') {
    if (world.reopenFails) return answer({ __status: 500 });
    world.issue.state = body.state;
    return answer({});
  }
  return answer({});
}
async function build(extra = {}) {
  const config = loadConfig(env(extra));
  const jobs = new JobStore(join(dir, 'jobs-' + counter++ + '.json'));
  await jobs.load();
  const dispatcher = createDispatcher(config, jobs, send, logger, () => clock);
  return { config, jobs, dispatcher };
}
// The ledger before the red default branch: the worker's done run of ticket 26, and the merge of its pull request #27 (ai/issue-26).
function seed(t, { number = 27, branch = 'ai/issue-26', sha = SHA, base = 'main' } = {}) {
  t.jobs.add({
    key: repo + '#26:ai:ready',
    label: 'ai:ready',
    status: 'done',
    created: clock - 3600000,
    finished: clock - 3000000,
    attempts: 0,
    event: {
      type: 'issues.labeled',
      label: 'ai:ready',
      repository: { full_name: repo, default_branch: 'main' },
      issue: { number: 26, title: 'Add the feature', body: '', labels: [] },
      sender: { login: 'marcel' },
    },
  });
  t.jobs.merges.push({ repository: repo, number, branch, sha, merged_at: clock - 10 * MINUTE, two_keys: false, base });
  world.pulls[number] = {
    number,
    state: 'closed',
    merged: true,
    title: 'Add the feature',
    head: { ref: branch, sha },
    base: { ref: base },
  };
}
function recordDeliveryAttempt(jobs) {
  const row = {
    schemaVersion: 1,
    jobKey: `${repo}#26:ai:ready`,
    conversationId: 'after-revert-delivery',
    repository: repo,
    issue: 26,
    pullRequest: 27,
    route: 'ai:ready',
    profile: 'smart',
    tier: 'smart',
    workflowKind: 'issue',
    workflowStage: 'work',
    round: 0,
    retry: 0,
    queuedAt: clock - 2 * 3600000,
    startedAt: clock - 2 * 3600000,
    finishedAt: clock - 3600000,
    terminalReason: 'completed',
    infrastructureKind: null,
    requestedModel: null,
    actualModel: null,
    actualProvider: null,
    tokens: {
      prompt: 1000,
      completion: 200,
      cache_read: 10,
      cache_write: 20,
      reasoning: 30,
    },
    costAmount: 0.25,
    costCurrency: 'USD',
    reviewVerdict: null,
  };
  jobs.recordAttempt(row);
  return row;
}
const red = (sha = SHA) => ({
  type: 'ci.main_failure',
  source: 'forgejo',
  action: 'action_run_failure',
  label: 'main:red',
  repository: { full_name: repo, default_branch: 'main' },
  issue: { number: 0, title: '', body: '', html_url: null, comments: 0, labels: [] },
  ci: { run_id: 1, workflow: 'ci.yaml', commit_sha: sha, status: 'failure', html_url: null },
  sender: { login: null },
});
// The revert pull request ai/revert-<n> as merged (by ForgeHands or a human) and the original, both listed as closed.
function merged(
  revertNumber,
  original,
  {
    body = 'Step: lint. error TS2322: Type string is not assignable to number.',
    mergedBy = 'forgehands',
    sha = SHA,
    base = 'main',
  } = {},
) {
  const revert = {
    number: revertNumber,
    state: 'closed',
    merged: true,
    merged_at: new Date(clock).toISOString(),
    merged_by: { login: mergedBy },
    title: 'WIP: Revert: Add the feature',
    body,
    head: { ref: 'ai/revert-' + original, sha: 'beef' + '0'.repeat(36) },
    base: { ref: base, repo: { default_branch: 'main' } },
  };
  world.pulls[revertNumber] = revert;
  world.closed = [revert, { ...world.pulls[original], merged_at: new Date(clock).toISOString() }];
  return revert;
}
const pushDefault = () => ({
  type: 'push.default',
  source: 'forgejo',
  repository: { full_name: repo, default_branch: 'main' },
  sender: { login: 'forgehands' },
  after: SHA,
});
// A push to a release branch, as the webhook normalizer hands it to the dispatcher.
const releasePush = (branch = 'release/1.0') => ({
  type: 'push.release',
  source: 'forgejo',
  branch,
  repository: { full_name: repo, default_branch: 'main' },
  sender: { login: 'forgehands' },
  after: SHA,
});
const comments = () =>
  world.writes
    .filter((write) => write.method === 'POST' && write.path === '/issues/26/comments')
    .map((write) => write.body.body);
const reopens = () =>
  world.writes.filter(
    (write) => write.method === 'PATCH' && write.path === '/issues/26' && write.body.state === 'open',
  );
const starts = () => openhands.filter((body) => body.agent_profile_id === WORKER);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-after-revert-'));
  clock = Date.parse('2026-11-18T12:00:00Z');
  world = freshWorld();
  openhands = [];
  logs = [];
});
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

test('a merged revert reopens the ticket, quotes the cause once, and starts the worker again with the new line', async () => {
  const t = await build();
  seed(t);
  await t.dispatcher.enqueue(red());
  assert.equal(t.jobs.reverts.length, 1);
  assert.equal(t.jobs.reverts[0].issue, 26);
  assert.equal(t.dispatcher.revertKeeper.reviewSource('owner/hello', 27)?.issue, 26);
  merged(40, 27);
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(world.issue.state, 'open', 'the ticket is reopened');
  assert.equal(reopens().length, 1);
  const cause = comments().filter((text) => /turned the CI of main red/.test(text));
  assert.equal(cause.length, 1, 'one comment with the cause');
  assert.match(
    cause[0],
    /the merge of #27 turned the CI of main red \(commit abcdef01\); it was reverted by #40\. Fix the cause, do not repeat the change that broke it\. Cause as the revert run found it:/,
  );
  assert.match(cause[0], /> Step: lint\. error TS2322/);
  const restarted = t.jobs.list().filter((job) => job.event.revert_retry);
  assert.equal(restarted.length, 1);
  assert.equal(restarted[0].label, 'ai:ready');
  assert.equal(t.jobs.reverts[0].restarted, true);
  assert.equal(t.jobs.reverts[0].state, 'handled');
  await t.dispatcher.tick();
  assert.equal(starts().length, 1);
  assert.match(
    starts()[0].initial_message.content[0].text,
    /You are started again because your earlier change broke the CI of the default branch and was reverted\. Read the comment on this issue with the cause first; do not repeat it\./,
  );
  // the same event again (a second push, a duplicate delivery): nothing more
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(comments().filter((text) => /turned the CI of main red/.test(text)).length, 1);
  assert.equal(t.jobs.list().filter((job) => job.event.revert_retry).length, 1);
  assert.equal(reopens().length, 1);
});

test('the original ticket is not closed again by the push that follows, while the retry runs', async () => {
  const t = await build();
  seed(t);
  await t.dispatcher.enqueue(red());
  merged(40, 27);
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(world.issue.state, 'open');
  assert.equal(world.writes.filter((write) => write.method === 'PATCH' && write.body.state === 'closed').length, 0);
});

test('the second revert of the same ticket hits the limit: the ticket is blocked, the human is called, nothing restarts', async () => {
  const t = await build({ HUMAN_LOGIN: 'marcel' });
  seed(t);
  await t.dispatcher.enqueue(red());
  merged(40, 27);
  await t.dispatcher.closeMergedTickets(pushDefault());
  // the retried work merges again and breaks the CI again
  seed(t, { number: 29, sha: SHA2 });
  await t.dispatcher.enqueue(red(SHA2));
  merged(41, 29, { sha: SHA2, body: 'Step: test. error: expected 2 got 3' });
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(t.jobs.list().filter((job) => job.event.revert_retry).length, 1, 'no second restart');
  const block = world.writes.filter((write) => write.method === 'POST' && write.path === '/issues/26/labels');
  assert.equal(block.length, 1, 'ai:blocked is put on the ticket');
  const notice = comments().find((text) => /started again 1 times already \(REVERT_RETRIES=1\)/.test(text));
  assert.match(notice, /^@marcel ForgeHands: the merge of #29 turned the CI red again and was reverted by #41\./);
  assert.match(notice, /It is blocked \(ai:blocked\): a human has to look at it\./);
  assert.equal(t.jobs.reverts.find((entry) => entry.number === 29).blocked, true);
});

test('a confirmed revert removes completion credit but retains attempts and spend on replay and restart', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: clock });
  const t = await build();
  seed(t);
  const attempt = recordDeliveryAttempt(t.jobs);
  assert.deepEqual(t.jobs.listAttempts(clock), [attempt]);
  await t.dispatcher.enqueue(red());

  const beforeRows = t.jobs.listAttempts(clock);
  assert.deepEqual(beforeRows, [attempt]);
  const before = attemptOutcomes(t.jobs, clock);
  assert.equal(before.length, 1);
  assert.equal(before[0].issue, 26);
  assert.equal(before[0].verifiedCompletions, 1);
  assert.deepEqual(before[0].attemptIds, [repo + '#26:ai:ready|after-revert-delivery']);

  merged(40, 27);
  await t.dispatcher.closeMergedTickets(pushDefault());
  const confirmed = attemptOutcomes(t.jobs, clock);
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0].issue, 26);
  assert.equal(confirmed[0].verifiedCompletions, 0);
  assert.equal(confirmed[0].reverted, true);
  assert.equal(confirmed[0].reopened, true);
  // Confirmation starts the scheduled revert and the fresh worker run.
  // Neither is a second copy of the original, already-paid delivery attempt.
  const newAttempt = {
    ...attempt,
    pullRequest: null,
    profile: WORKER,
    tier: 'free',
    workflowStage: 'ordinary',
    queuedAt: clock,
    startedAt: clock,
    finishedAt: null,
    terminalReason: null,
    tokens: null,
    costAmount: null,
    costCurrency: null,
  };
  const revertJobKey = repo + '!pr27:main:red:' + SHA.slice(0, 8);
  const confirmedRows = [
    ...beforeRows,
    {
      ...newAttempt,
      jobKey: revertJobKey,
      conversationId: 'conv-1',
      issue: 27,
      route: 'main:red',
      profile: REVERTER,
      workflowKind: 'main_red',
    },
    { ...newAttempt, conversationId: 'conv-2' },
  ];
  assert.deepEqual(confirmed[0].attemptIds, [
    revertJobKey + '|conv-1',
    ...before[0].attemptIds,
    attempt.jobKey + '|conv-2',
  ]);
  assert.deepEqual(t.jobs.listAttempts(clock), confirmedRows);

  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.deepEqual(attemptOutcomes(t.jobs, clock), confirmed);
  assert.deepEqual(t.jobs.listAttempts(clock), confirmedRows);
  await t.jobs.persist(clock);
  const reloaded = new JobStore(t.jobs.file);
  await reloaded.load();
  assert.deepEqual(attemptOutcomes(reloaded, clock), confirmed);
  assert.deepEqual(reloaded.listAttempts(clock), confirmedRows);
  const restarted = createDispatcher(t.config, reloaded, send, logger, () => clock);
  await restarted.closeMergedTickets(pushDefault());
  assert.deepEqual(attemptOutcomes(reloaded, clock), confirmed);
  assert.deepEqual(reloaded.listAttempts(clock), confirmedRows);
  assert.equal(openhands.length, 2);
});

test('a red default branch keeps completion credit when revert retries are disabled and no revert is confirmed', async () => {
  const t = await build({ REVERT_RETRIES: '0' });
  seed(t);
  const attempt = recordDeliveryAttempt(t.jobs);
  assert.deepEqual(t.jobs.listAttempts(clock), [attempt]);
  const before = attemptOutcomes(t.jobs, clock);
  assert.equal(before.length, 1);
  assert.equal(before[0].issue, 26);
  assert.equal(before[0].verifiedCompletions, 1);

  await t.dispatcher.enqueue(red());
  assert.equal(t.jobs.reverts.filter((entry) => entry.issue === 26).length, 0);
  assert.equal(t.dispatcher.revertKeeper.revertOf(repo, 27), undefined);
  assert.equal(
    t.jobs.list().some((job) => job.event.revert_retry),
    false,
  );
  const after = attemptOutcomes(t.jobs, clock);
  assert.equal(after.length, 1);
  assert.equal(after[0].issue, 26);
  assert.equal(after[0].verifiedCompletions, 1);
  assert.equal(after[0].reverted, null);
  assert.equal(after[0].reopened, null);
});

test('REVERT_RETRIES=0 keeps review metadata only: no reopen, no comment, no restart', async () => {
  const t = await build({ REVERT_RETRIES: '0' });
  seed(t);
  await t.dispatcher.enqueue(red());
  assert.equal(t.jobs.reverts.length, 1);
  assert.equal(t.jobs.reverts[0].issue, 0);
  assert.equal(t.jobs.reverts[0].sha, SHA);
  const source = t.dispatcher.revertKeeper.reviewSource('owner/hello', 27);
  assert.equal(source, t.jobs.reverts[0]);
  assert.equal(source.number, 27);
  assert.equal(source.sha, SHA);
  assert.equal(source.issue, 0);
  assert.equal(source.restarted, undefined);
  assert.equal(source.reopened, undefined);
  assert.equal(t.dispatcher.revertKeeper.revertOf('owner/hello', 27), undefined);
  merged(40, 27);
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(reopens().length, 0);
  assert.equal(comments().filter((text) => /turned the CI/.test(text)).length, 0);
  assert.equal(t.jobs.list().filter((job) => job.event.revert_retry).length, 0);
  assert.equal(loadConfig(env({ REVERT_RETRIES: '0' })).revertRetries, 0);
  assert.equal(loadConfig(env()).revertRetries, 1);
  assert.throws(() => loadConfig(env({ REVERT_RETRIES: '6' })), /REVERT_RETRIES must be an integer between 0 and 5/);
});

test('reloaded review metadata is local, scoped by repository and pull request, and not restart-eligible', async () => {
  const t = await build({ REVERT_RETRIES: '0' });
  seed(t);
  await t.dispatcher.enqueue(red());
  await t.jobs.persist(clock);

  const reloaded = new JobStore(t.jobs.file);
  await reloaded.load();
  const again = createDispatcher(t.config, reloaded, send, logger, () => clock);
  const calls = world.transportCalls;
  const writes = world.writes.length;
  const source = again.revertKeeper.reviewSource('owner/hello', 27);
  assert.ok(source);
  assert.equal(source, reloaded.reverts[0]);
  assert.equal(source.number, 27);
  assert.equal(source.sha, SHA);
  assert.equal(source.issue, 0);
  assert.equal(again.revertKeeper.reviewSource('OWNER/HELLO', 27), source);
  assert.equal(again.revertKeeper.reviewSource('owner/other', 27), undefined);
  assert.equal(again.revertKeeper.reviewSource('owner/hello', 28), undefined);
  assert.equal(again.revertKeeper.revertOf('owner/hello', 27), undefined);
  assert.equal(world.transportCalls, calls);
  assert.equal(world.writes.length, writes);
});

test('a failed queue save keeps pre-existing revert metadata and drops the failed job', async () => {
  const t = await build();
  seed(t);
  const existing = {
    repository: 'Owner/Hello',
    number: 27,
    issue: 0,
    sha: SHA,
    state: 'started',
    at: clock - MINUTE,
  };
  t.jobs.reverts.push(existing);
  const persist = t.jobs.persist.bind(t.jobs);
  let calls = 0;
  t.jobs.persist = async (now) => {
    calls += 1;
    if (calls === 2) throw new Error('ledger unavailable');
    return persist(now);
  };
  await assert.rejects(t.dispatcher.enqueue(red()), /ledger unavailable/);
  assert.equal(t.dispatcher.revertKeeper.reviewSource('owner/hello', 27), existing);
  assert.equal(t.jobs.reverts.length, 1);
  assert.equal(
    t.jobs.list().filter((job) => job.key.startsWith(repo + '!pr27:')).length,
    0,
    'the failed job is removed',
  );
  assert.equal(t.jobs.noted('main_red:' + repo + '@' + SHA), false, 'the red delivery can be retried');
});

test('a revert of a bot pull request or of a pull request without a ticket is review metadata only', async () => {
  const t = await build();
  seed(t, { number: 30, branch: 'renovate/dep-1.x' });
  await t.dispatcher.enqueue(red());
  assert.equal(t.jobs.reverts.length, 1, 'review metadata for a bot pull request');
  const source = t.dispatcher.revertKeeper.reviewSource('owner/hello', 30);
  assert.ok(source);
  assert.equal(source.number, 30);
  assert.equal(source.sha, SHA);
  assert.equal(source.issue, 0);
  merged(50, 30);
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(reopens().length, 0);
  assert.equal(comments().filter((text) => /turned the CI/.test(text)).length, 0);
  assert.equal(t.jobs.list().filter((job) => job.event.revert_retry).length, 0);
});

test('a revert merged by a human counts the same', async () => {
  const t = await build();
  seed(t);
  await t.dispatcher.enqueue(red());
  merged(40, 27, { mergedBy: 'marcel' });
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(reopens().length, 1);
  assert.equal(comments().filter((text) => /turned the CI of main red/.test(text)).length, 1);
  assert.equal(t.jobs.list().filter((job) => job.event.revert_retry).length, 1);
});

test('a reopen that fails is logged and does not crash; the next push tries again and then does the rest once', async () => {
  const t = await build();
  seed(t);
  await t.dispatcher.enqueue(red());
  merged(40, 27);
  world.reopenFails = true;
  assert.equal(await t.dispatcher.closeMergedTickets(pushDefault()), 0);
  assert.ok(logs.some((line) => /could not reopen #26 of owner\/hello after its revert #40/.test(line)));
  assert.equal(
    comments().filter((text) => /turned the CI/.test(text)).length,
    0,
    'no comment before the reopen worked',
  );
  assert.equal(t.jobs.reverts[0].state, 'merged');
  world.reopenFails = false;
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(world.issue.state, 'open');
  assert.equal(comments().filter((text) => /turned the CI of main red/.test(text)).length, 1);
  assert.equal(t.jobs.list().filter((job) => job.event.revert_retry).length, 1);
});

test('the revert record survives a restart: the ledger reloads it, and the duplicate after the restart does nothing', async () => {
  const t = await build();
  seed(t);
  await t.dispatcher.enqueue(red());
  merged(40, 27);
  await t.dispatcher.closeMergedTickets(pushDefault());
  await t.jobs.persist(clock);
  const reloaded = new JobStore(join(dir, t.jobs.file.split('/').pop()));
  await reloaded.load();
  assert.equal(reloaded.reverts.length, 1);
  assert.equal(reloaded.reverts[0].restarted, true);
  const again = createDispatcher(t.config, reloaded, send, logger, () => clock);
  assert.equal(again.revertKeeper.reviewSource('owner/hello', 27)?.issue, 26);
  await again.closeMergedTickets(pushDefault());
  assert.equal(comments().filter((text) => /turned the CI of main red/.test(text)).length, 1);
});

test('the restarted run message carries the line; a first run does not', () => {
  const config = loadConfig(env());
  const event = {
    type: 'issues.labeled',
    label: 'ai:ready',
    repository: { full_name: repo, default_branch: 'main' },
    issue: { number: 26, title: 'T', body: 'B', labels: [] },
    sender: { login: null },
  };
  assert.ok(!buildPrompt(event, config).includes('You are started again'));
  assert.match(
    buildPrompt({ ...event, revert_retry: true }, config),
    /You are started again because your earlier change broke the CI of the default branch and was reverted\. Read the comment on this issue with the cause first; do not repeat it\./,
  );
});

test('the revert run ends with a comment that names the failing step, and writes it into the pull request body', () => {
  const config = loadConfig(env());
  const prompt = buildPrompt(
    {
      type: 'ci.main_failure',
      source: 'forgejo',
      action: 'main_red',
      label: 'main:red',
      repository: { full_name: repo, default_branch: 'main' },
      issue: { number: 27, title: 'Add', body: '', labels: [] },
      ci: { commit_sha: SHA, workflow: 'ci.yaml' },
      sender: { login: null },
    },
    config,
  );
  assert.match(prompt, /names the failing step \(the command or the check\) and the first lines of its error/);
  assert.match(prompt, /put the same text into the body of the revert pull request/);
});

test('secrets and tokens in the quoted cause are redacted; commit ids stay', () => {
  assert.equal(
    redact('token=abcdef12 and tok-secret-value here', ['tok-secret-value']),
    'token=[redacted] and [redacted] here',
  );
  assert.equal(redact('password: hunter22', []), 'password: [redacted]');
  assert.equal(redact('commit ' + SHA, []), 'commit ' + SHA);
  assert.equal(redact('key ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', []), 'key [redacted]');
});

test('a token in the revert pull request body never reaches the comment', async () => {
  const t = await build();
  seed(t);
  await t.dispatcher.enqueue(red());
  merged(40, 27, { body: 'failing: tok-secret-value leaked, token=zzz' });
  await t.dispatcher.closeMergedTickets(pushDefault());
  const cause = comments().find((text) => /turned the CI of main red/.test(text));
  assert.doesNotMatch(cause, /tok-secret-value/);
  assert.match(cause, /token=\[redacted\]/);
});

// Forgejo's shape of a merged pull request whose head branch was deleted: head.ref is refs/pull/<n>/head, head.label still names the branch.
function forgejoShape(number, label, { sha = SHA, title = 'Add the feature', body = '' } = {}) {
  return {
    number,
    state: 'closed',
    merged: true,
    merged_at: new Date(clock).toISOString(),
    title,
    body,
    head: { ref: 'refs/pull/' + number + '/head', label, sha },
    base: { ref: 'main', repo: { default_branch: 'main' } },
  };
}
// Pull request 27 (ticket 26) and its revert 40 as Forgejo lists them after the merges: both branches are gone, both are listed as closed.
function mergedAsForgejo(
  revertNumber,
  original,
  { body = 'Step: lint. error TS2322: Type string is not assignable to number.' } = {},
) {
  const revert = forgejoShape(revertNumber, 'ai/revert-' + original, {
    title: 'WIP: Revert: Add the feature',
    body,
    sha: 'beef' + '0'.repeat(36),
  });
  world.pulls[revertNumber] = revert;
  world.pulls[original] = forgejoShape(original, 'ai/issue-26');
  world.closed = [revert, world.pulls[original]];
  return revert;
}

test('the helper names the branch of a Forgejo pull request: head.ref when it is a branch, else head.label without the owner of a fork', () => {
  assert.equal(pullBranch({ head: { ref: 'ai/issue-26', label: 'ai/issue-26' } }), 'ai/issue-26');
  assert.equal(pullBranch({ head: { ref: 'refs/pull/27/head', label: 'ai/issue-26' } }), 'ai/issue-26');
  assert.equal(pullBranch({ head: { ref: 'refs/pull/30/head', label: 'ai/revert-29' } }), 'ai/revert-29');
  assert.equal(pullBranch({ head: { ref: 'refs/pull/27/head', label: 'forker:ai/issue-26' } }), 'ai/issue-26');
  assert.equal(pullBranch({ head: { ref: 'refs/pull/27/head', label: '' } }), '');
  assert.equal(pullBranch({}), '');
  assert.equal(pullBranch(null), '');
  assert.ok(isPullRef('refs/pull/27/head'));
  assert.ok(!isPullRef('ai/issue-26'));
  assert.ok(REVERT_BRANCH.test(pullBranch({ head: { ref: 'refs/pull/30/head', label: 'ai/revert-29' } })));
});

test('a revert of a bot or ticketless pull request is recognised by its label too: the bot path, a fork is not', () => {
  const rules = { authors: new Set(), prefixes: [] };
  const revert = {
    head: { ref: 'refs/pull/30/head', label: 'ai/revert-29', repo: { full_name: repo } },
    user: { login: 'forgehands' },
  };
  assert.equal(isBotPull(rules, revert, repo), true);
  const fork = {
    head: { ref: 'refs/pull/30/head', label: 'forker:ai/revert-29', repo: { full_name: 'forker/hello' } },
    user: { login: 'forker' },
  };
  assert.equal(isBotPull(rules, fork, repo), false);
  const agent = {
    head: { ref: 'refs/pull/27/head', label: 'ai/issue-26', repo: { full_name: repo } },
    user: { login: 'forgehands' },
  };
  assert.equal(isBotPull(rules, agent, repo), false, 'an agent branch is never a bot pull request');
});

test('a merged revert whose pull request reports refs/pull/<n>/head is found by its label: reopened, commented once, started again once', async () => {
  const t = await build();
  seed(t);
  await t.dispatcher.enqueue(red());
  assert.equal(t.jobs.reverts.length, 1);
  mergedAsForgejo(40, 27);
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(world.issue.state, 'open', 'the ticket is reopened');
  assert.equal(reopens().length, 1);
  const cause = comments().filter((text) => /turned the CI of main red/.test(text));
  assert.equal(cause.length, 1);
  assert.match(cause[0], /the merge of #27 turned the CI of main red \(commit abcdef01\); it was reverted by #40\./);
  assert.equal(t.jobs.list().filter((job) => job.event.revert_retry).length, 1);
  assert.equal(t.jobs.reverts[0].restarted, true);
  assert.equal(t.jobs.reverts[0].state, 'handled');
  // the next push, while the forge still lists the same pull requests: nothing more
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(reopens().length, 1);
  assert.equal(comments().filter((text) => /turned the CI of main red/.test(text)).length, 1);
  assert.equal(t.jobs.list().filter((job) => job.event.revert_retry).length, 1);
});

test('onMainFailure names the branch from the pull request when the ledger holds a pull request ref: the record is made, the revert is found', async () => {
  const t = await build();
  seed(t);
  t.jobs.merges[0].branch = 'refs/pull/27/head';
  world.pulls[27] = forgejoShape(27, 'ai/issue-26');
  assert.equal((await t.dispatcher.enqueue(red())).status, 'queued');
  assert.equal(t.jobs.reverts.length, 1);
  assert.equal(t.jobs.reverts[0].issue, 26);
  mergedAsForgejo(40, 27);
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(reopens().length, 1);
  assert.equal(t.jobs.list().filter((job) => job.event.revert_retry).length, 1);
});

test('a red revert whose ledger holds a pull request ref is told as a revert, not as an agent merge', async () => {
  const t = await build();
  t.jobs.merges.push({
    repository: repo,
    number: 40,
    branch: 'refs/pull/40/head',
    sha: SHA,
    merged_at: clock - MINUTE,
    two_keys: false,
  });
  world.pulls[40] = forgejoShape(40, 'ai/revert-27', { title: 'WIP: Revert: Add the feature' });
  const before = t.jobs.reverts.length;
  assert.equal((await t.dispatcher.enqueue(red())).status, 'revert_red_told');
  assert.equal(t.jobs.reverts.length, before);
  assert.equal(t.jobs.reverts.length, 0, 'no record for a revert of a revert');
  await t.dispatcher.tick();
  assert.equal(starts().length, 0);
});

test('a missing record of a merged revert is made again from the ledger: the ticket of its merge is reopened and started once', async () => {
  const t = await build();
  seed(t); // the merge of #27 is in the ledger; no red run was recorded, so there is no record
  assert.equal(t.jobs.reverts.length, 0);
  mergedAsForgejo(40, 27);
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(t.jobs.reverts.length, 1, 'the record is made now');
  assert.equal(t.jobs.reverts[0].issue, 26);
  assert.equal(t.jobs.reverts[0].sha, SHA);
  assert.ok(
    logs.some((line) => /the record of its revert was missing, made again from the ledger \(ticket #26\)/.test(line)),
  );
  assert.equal(reopens().length, 1);
  assert.equal(comments().filter((text) => /turned the CI of main red/.test(text)).length, 1);
  assert.equal(t.jobs.list().filter((job) => job.event.revert_retry).length, 1);
  assert.equal(t.jobs.reverts[0].state, 'handled');
});

test('a missing record is made again even when the ledger kept the merge as a pull request ref: the branch comes from the pull request', async () => {
  const t = await build();
  seed(t);
  t.jobs.merges[0].branch = 'refs/pull/27/head';
  world.pulls[27] = forgejoShape(27, 'ai/issue-26');
  mergedAsForgejo(40, 27);
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(t.jobs.reverts.length, 1);
  assert.equal(t.jobs.reverts[0].issue, 26);
  assert.equal(reopens().length, 1);
});

test('no record is made for a merged revert whose ledger merge is not an agent branch', async () => {
  const t = await build();
  seed(t, { number: 27, branch: 'renovate/dep-1.x' });
  mergedAsForgejo(40, 27);
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(t.jobs.reverts.length, 0);
  assert.equal(reopens().length, 0);
  assert.equal(t.jobs.list().filter((job) => job.event.revert_retry).length, 0);
});

test('a revert with no merge in the ledger at all is not recorded either', async () => {
  const t = await build();
  mergedAsForgejo(40, 27);
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(t.jobs.reverts.length, 0);
  assert.equal(reopens().length, 0);
});

test('two pushes that see the same merged revert at once: one cause comment, one reopen, one restart', async () => {
  const t = await build();
  seed(t);
  await t.dispatcher.enqueue(red());
  merged(40, 27);
  const [first, second] = await Promise.all([
    t.dispatcher.closeMergedTickets(pushDefault()),
    t.dispatcher.closeMergedTickets(pushDefault()),
  ]);
  assert.equal(first + second, 1, 'one of the two does the work');
  assert.equal(reopens().length, 1, 'one reopen');
  assert.equal(comments().filter((text) => /turned the CI of main red/.test(text)).length, 1, 'one cause comment');
  assert.equal(t.jobs.list().filter((job) => job.event.revert_retry).length, 1, 'one restart');
  assert.equal(t.jobs.reverts.length, 1, 'one record');
  assert.equal(t.jobs.reverts[0].restarted, true);
  assert.equal(t.jobs.reverts[0].state, 'handled');
});

test('two pushes that see a missing record at once: one record, one cause comment, one restart', async () => {
  const t = await build();
  seed(t); // no red run was recorded: the record is made from the ledger by recoverRevert
  t.jobs.merges[0].branch = 'refs/pull/27/head'; // its branch is read from the forge, which waits: both events reach recoverRevert
  world.pulls[27] = forgejoShape(27, 'ai/issue-26');
  mergedAsForgejo(40, 27);
  await Promise.all([t.dispatcher.closeMergedTickets(pushDefault()), t.dispatcher.closeMergedTickets(pushDefault())]);
  assert.equal(t.jobs.reverts.length, 1, 'one record for the merge');
  assert.equal(reopens().length, 1);
  assert.equal(comments().filter((text) => /turned the CI of main red/.test(text)).length, 1);
  assert.equal(t.jobs.list().filter((job) => job.event.revert_retry).length, 1);
});

test('the cause comment fails once: the next push comments once, and the restart happens then, not twice', async () => {
  const t = await build();
  seed(t);
  await t.dispatcher.enqueue(red());
  merged(40, 27);
  world.commentFails = true;
  assert.equal(await t.dispatcher.closeMergedTickets(pushDefault()), 0);
  assert.ok(logs.some((line) => /could not comment on #26 after its revert/.test(line)));
  assert.equal(comments().filter((text) => /turned the CI/.test(text)).length, 0);
  assert.equal(t.jobs.list().filter((job) => job.event.revert_retry).length, 0, 'no restart before the comment');
  assert.equal(t.jobs.reverts[0].commented, undefined);
  world.commentFails = false;
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(comments().filter((text) => /turned the CI of main red/.test(text)).length, 1);
  assert.equal(t.jobs.list().filter((job) => job.event.revert_retry).length, 1);
  await t.dispatcher.closeMergedTickets(pushDefault());
  assert.equal(comments().filter((text) => /turned the CI of main red/.test(text)).length, 1);
  assert.equal(reopens().length, 1);
});

test('a merged revert into a release branch reopens the ticket of the merge into that branch, once, and the comment names the branch', async () => {
  const t = await build();
  seed(t, { base: 'release/1.0' });
  merged(40, 27, { base: 'release/1.0' });
  assert.equal(await t.dispatcher.closeMergedTickets(releasePush()), 1);
  assert.equal(world.issue.state, 'open', 'the ticket of the release merge is reopened');
  assert.equal(reopens().length, 1);
  assert.equal(comments().length, 1);
  assert.match(comments()[0], /turned the CI of release\/1\.0 red/);
  // the same push again: nothing more is done
  await t.dispatcher.closeMergedTickets(releasePush());
  assert.equal(reopens().length, 1);
  assert.equal(comments().length, 1);
});

test('a revert merged into the default branch is not read from a release branch push', async () => {
  const t = await build();
  seed(t, { base: 'main' });
  merged(40, 27, { base: 'main' });
  assert.equal(await t.dispatcher.closeMergedTickets(releasePush()), 0);
  assert.equal(reopens().length, 0);
  assert.equal(comments().length, 0);
  assert.equal(t.jobs.merges[0].reverted_by, undefined, 'the default-branch merge is not marked by a release push');
});

test('a revert merged into a release branch does not count a merge that went into the default branch', async () => {
  const t = await build();
  seed(t, { base: 'main' });
  merged(40, 27, { base: 'release/1.0' });
  assert.equal(await t.dispatcher.closeMergedTickets(releasePush()), 0);
  assert.equal(reopens().length, 0);
  assert.equal(t.jobs.merges[0].reverted_by, undefined);
});

test('a release branch push closes no ticket of a merged agent pull request, only reads reverts', async () => {
  const t = await build();
  seed(t, { base: 'release/1.0' });
  world.issue.state = 'open';
  world.closed = [{ ...world.pulls[27], merged_at: new Date(clock).toISOString() }];
  assert.equal(await t.dispatcher.closeMergedTickets(releasePush()), 0);
  assert.equal(
    world.writes.filter((write) => write.method === 'PATCH' && write.body?.state === 'closed').length,
    0,
    'no ticket is closed by a release branch push',
  );
  assert.equal(world.issue.state, 'open');
});

test('a revert of a merge into a release branch is still ignored by a push to the default branch', async () => {
  const t = await build();
  seed(t, { base: 'release/1.0' });
  merged(40, 27, { base: 'release/1.0' });
  assert.equal(await t.dispatcher.closeMergedTickets(pushDefault()), 0);
  assert.equal(reopens().length, 0);
});

test('a push to a release branch is normalized as a release push only when pushes are on', () => {
  const payload = {
    ref: 'refs/heads/release/1.0',
    after: SHA,
    repository: { full_name: repo, default_branch: 'main', clone_url: null, html_url: null },
    sender: { login: 'forgehands' },
  };
  const allowed = new Set([repo]);
  const on = normalizeEvent('push', payload, allowed, [], { pushes: true });
  assert.equal(on?.type, 'push.release');
  assert.equal(on?.branch, 'release/1.0');
  assert.equal(normalizeEvent('push', payload, allowed, [], { pushes: false }), null, 'no pushes, no release push');
  for (const ref of ['refs/heads/release/1.0.1', 'refs/heads/release-1.0', 'refs/heads/feat/x']) {
    const other = normalizeEvent('push', { ...payload, ref }, allowed, [], { pushes: true });
    assert.equal(other, null, ref + ' is not a release branch push');
  }
  const main = normalizeEvent('push', { ...payload, ref: 'refs/heads/main' }, allowed, [], { pushes: true });
  assert.equal(main?.type, 'push.default', 'the default branch keeps its own event');
});
