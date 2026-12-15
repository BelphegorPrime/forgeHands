// @ts-nocheck -- fixtures follow test/ledger-file.test.ts, whose loose typing is deliberate.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { attemptOutcomes } from '#src/agent/attempt-outcomes.js';
import { JobStore } from '#src/store/jobs.js';

const DAY = 86400000;
const NOW = 1_700_000_000_000;
const repo = 'owner/hello';
let dir;
let store;

const attempt = (over = {}) => ({
  schemaVersion: 1,
  jobKey: repo + '#5:ai:ready',
  conversationId: 'c1',
  repository: repo,
  issue: 5,
  pullRequest: null,
  route: 'ai:ready',
  profile: 'smart',
  tier: 'smart',
  workflowKind: 'issue',
  workflowStage: 'work',
  round: 0,
  retry: 0,
  queuedAt: null,
  startedAt: NOW - DAY,
  finishedAt: NOW - DAY + 1000,
  terminalReason: null,
  infrastructureKind: null,
  requestedModel: null,
  actualModel: null,
  actualProvider: null,
  tokens: null,
  costAmount: null,
  costCurrency: null,
  reviewVerdict: null,
  ...over,
});
const merge = (over = {}) => ({
  repository: repo,
  number: 50,
  branch: 'ai/issue-5',
  sha: 'abc',
  merged_at: NOW,
  two_keys: false,
  ...over,
});
const job = (over = {}) => ({
  key: repo + '#8:ai:ready',
  label: 'ai:ready',
  event: {
    type: 'issues.labeled',
    label: 'ai:ready',
    repository: { full_name: repo },
    issue: { number: 8, title: 'T', body: '', labels: [] },
    sender: { login: 'marcel' },
  },
  status: 'done',
  created: NOW - DAY,
  finished: NOW - DAY,
  merged_at: NOW,
  merged_by: 'human',
  ...over,
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-attempt-outcomes-'));
  store = new JobStore(join(dir, 'jobs.json'), { error() {} });
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test('(a) two attempts of issue 5 plus an agent merge of ai/issue-5 make one verified outcome', () => {
  store.recordAttempt(attempt({ conversationId: 'c1' }));
  store.recordAttempt(attempt({ conversationId: 'c2' }));
  store.merges.push(merge());
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  const outcome = outcomes[0];
  assert.equal(outcome.key, 'owner/hello#5');
  assert.equal(outcome.repository, repo);
  assert.equal(outcome.issue, 5);
  assert.deepEqual(outcome.pullRequests, [50]);
  assert.deepEqual(outcome.attemptIds, [repo + '#5:ai:ready|c1', repo + '#5:ai:ready|c2']);
  assert.equal(outcome.merged, true);
  assert.equal(outcome.mergedAt, NOW);
  assert.equal(outcome.verifiedCompletions, 1);
  assert.equal(outcome.reviewVerdict, null);
  assert.equal(outcome.reverted, null);
  assert.equal(outcome.reopened, null);
});

test('(c) a merge on branch ai/revert-9 makes no outcome and no delivery', () => {
  store.merges.push(merge({ number: 9, branch: 'ai/revert-9' }));
  assert.deepEqual(attemptOutcomes(store, NOW), []);
});

test('(d) an attempt with issue null and pullRequest 77 and no merge of PR 77 is ignored', () => {
  store.recordAttempt(attempt({ issue: null, pullRequest: 77, jobKey: repo + '#pr77:review' }));
  assert.deepEqual(attemptOutcomes(store, NOW), []);
});

test('(e) an attempt of issue 6 with no merge facts has merged null and no verified completion', () => {
  store.recordAttempt(attempt({ issue: 6, jobKey: repo + '#6:ai:ready' }));
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].key, 'owner/hello#6');
  assert.equal(outcomes[0].merged, null);
  assert.equal(outcomes[0].mergedAt, null);
  assert.equal(outcomes[0].verifiedCompletions, 0);
  assert.deepEqual(outcomes[0].pullRequests, []);
  assert.deepEqual(outcomes[0].attemptIds, [repo + '#6:ai:ready|c1']);
});

test('(f) the same merge pushed twice counts once', () => {
  store.recordAttempt(attempt());
  const record = merge();
  store.merges.push(record, record);
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.deepEqual(outcomes[0].pullRequests, [50]);
  assert.equal(outcomes[0].verifiedCompletions, 1);
});

test('(g) a human-merged job with no merge record makes a verified outcome for issue 8', () => {
  store.add(job());
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].key, 'owner/hello#8');
  assert.equal(outcomes[0].issue, 8);
  assert.equal(outcomes[0].merged, true);
  assert.equal(outcomes[0].mergedAt, NOW);
  assert.equal(outcomes[0].verifiedCompletions, 1);
  assert.deepEqual(outcomes[0].pullRequests, []);
});

test('(h) the result is sorted by key and the store facts are left unchanged', () => {
  store.recordAttempt(attempt({ issue: 6, jobKey: repo + '#6:ai:ready' }));
  store.recordAttempt(attempt({ issue: 5, conversationId: 'c2' }));
  store.merges.push(merge());
  store.reverts.push({ repository: repo, number: 50, issue: 5, sha: 'abc', state: 'started', at: NOW });
  store.add(job());
  const mergesBefore = structuredClone(store.merges);
  const revertsBefore = structuredClone(store.reverts);
  const first = attemptOutcomes(store, NOW);
  const second = attemptOutcomes(store, NOW);
  assert.deepEqual(
    first.map((outcome) => outcome.key),
    ['owner/hello#5', 'owner/hello#6', 'owner/hello#8'],
  );
  assert.deepEqual(second, first);
  assert.deepEqual(store.merges, mergesBefore);
  assert.deepEqual(store.reverts, revertsBefore);
});
test('(b) a merged revert record for the latest merge makes verifiedCompletions 0 and reverted true', () => {
  store.recordAttempt(attempt({ conversationId: 'c1' }));
  store.recordAttempt(attempt({ conversationId: 'c2' }));
  store.merges.push(merge());
  const before = attemptOutcomes(store, NOW);
  assert.equal(before[0].verifiedCompletions, 1);
  store.reverts.push({ repository: repo, number: 50, issue: 5, sha: 'abc', state: 'merged', revert: 51, at: NOW });
  const after = attemptOutcomes(store, NOW);
  assert.equal(after.length, 1);
  assert.deepEqual(after[0].pullRequests, [50]);
  assert.deepEqual(after[0].attemptIds, [repo + '#5:ai:ready|c1', repo + '#5:ai:ready|c2']);
  assert.equal(after[0].verifiedCompletions, 0);
  assert.equal(after[0].reverted, true);
  assert.equal(after[0].reopened, null);
});
test('(i) a revert record with state started leaves reverted null and verifiedCompletions 1', () => {
  store.recordAttempt(attempt());
  store.merges.push(merge());
  store.reverts.push({ repository: repo, number: 50, issue: 5, sha: 'abc', state: 'started', at: NOW });
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].reverted, null);
  assert.equal(outcomes[0].verifiedCompletions, 1);
});
test('(j) a merge record with reverted_by set makes reverted true and verifiedCompletions 0', () => {
  store.recordAttempt(attempt());
  store.merges.push(merge({ reverted_by: 51 }));
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes[0].reverted, true);
  assert.equal(outcomes[0].verifiedCompletions, 0);
});
test('(k) a revert followed by a later merge keeps reverted for the latest merge only', () => {
  store.recordAttempt(attempt());
  store.merges.push(merge());
  store.reverts.push({ repository: repo, number: 50, issue: 5, sha: 'abc', state: 'merged', revert: 51, at: NOW });
  store.merges.push(merge({ number: 60, merged_at: NOW + 1000 }));
  let outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.deepEqual(outcomes[0].pullRequests, [50, 60]);
  assert.equal(outcomes[0].reverted, null);
  assert.equal(outcomes[0].verifiedCompletions, 1);
  store.reverts.push({
    repository: repo,
    number: 60,
    issue: 5,
    sha: 'def',
    state: 'merged',
    revert: 61,
    at: NOW + 2000,
  });
  outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].reverted, true);
  assert.equal(outcomes[0].verifiedCompletions, 0);
});
test('(l) a revert record with reopened true makes reopened true', () => {
  store.recordAttempt(attempt());
  store.reverts.push({ repository: repo, number: 50, issue: 5, sha: 'abc', state: 'handled', reopened: true, at: NOW });
  let outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes[0].reopened, true);
  store.reverts.length = 0;
  outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes[0].reopened, null);
});
test('(m) a replayed revert record changes nothing versus one record', () => {
  store.recordAttempt(attempt());
  store.merges.push(merge());
  const record = { repository: repo, number: 50, issue: 5, sha: 'abc', state: 'merged', revert: 51, at: NOW };
  store.reverts.push(record, record);
  const duplicated = attemptOutcomes(store, NOW);
  store.reverts.length = 0;
  store.reverts.push(record);
  const single = attemptOutcomes(store, NOW);
  assert.deepEqual(single, duplicated);
});
test('(n) later attempt reviewVerdict wins for an outcome', () => {
  store.recordAttempt(
    attempt({
      conversationId: 'c1',
      issue: 5,
      pullRequest: 50,
      startedAt: NOW - 2 * DAY,
      reviewVerdict: 'changes_requested',
    }),
  );
  store.recordAttempt(
    attempt({ conversationId: 'c2', issue: 5, pullRequest: 50, startedAt: NOW - DAY, reviewVerdict: 'approved' }),
  );
  store.merges.push(merge());
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].reviewVerdict, 'approved');
});
test('(o) earlier attempt reviewVerdict used when later one is null', () => {
  store.recordAttempt(
    attempt({
      conversationId: 'c1',
      issue: 5,
      pullRequest: 50,
      startedAt: NOW - 2 * DAY,
      reviewVerdict: 'changes_requested',
    }),
  );
  store.recordAttempt(
    attempt({ conversationId: 'c2', issue: 5, pullRequest: 50, startedAt: NOW - DAY, reviewVerdict: null }),
  );
  store.merges.push(merge());
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].reviewVerdict, 'changes_requested');
});
test('(p) attempt with non-linked pullRequest is ignored for reviewVerdict', () => {
  store.recordAttempt(attempt({ issue: 5, pullRequest: 99, reviewVerdict: 'approved' }));
  store.merges.push(merge());
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].reviewVerdict, null);
});
test('(q) null-issue attempt with linked pullRequest joins issue and sets reviewVerdict', () => {
  store.recordAttempt(attempt({ issue: null, pullRequest: 50, reviewVerdict: 'blocked', conversationId: 'c9' }));
  store.merges.push(merge());
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].reviewVerdict, 'blocked');
  assert.ok(outcomes[0].attemptIds.includes(repo + '#5:ai:ready|c9'));
});

test('identical PR numbers in different repositories keep separate outcomes after a restart', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const otherRepo = 'owner/other';
  store.merges.push(merge(), merge({ repository: otherRepo }));
  const homeKey = repo + '#pr50:review';
  const otherKey = otherRepo + '#pr50:review';
  store.recordAttempt(
    attempt({ issue: null, pullRequest: 50, reviewVerdict: 'approved', jobKey: homeKey, conversationId: 'home' }),
  );
  store.recordAttempt(
    attempt({
      repository: otherRepo,
      issue: null,
      pullRequest: 50,
      reviewVerdict: 'blocked',
      jobKey: otherKey,
      conversationId: 'other',
    }),
  );
  store.reverts.push({ repository: otherRepo, number: 50, issue: 5, sha: 'abc', state: 'merged', revert: 51, at: NOW });

  await store.persist(NOW);
  const loaded = new JobStore(join(dir, 'jobs.json'), { error() {} });
  await loaded.load();
  const outcomes = attemptOutcomes(loaded, NOW);
  assert.deepEqual(outcomes, attemptOutcomes(store, NOW));
  assert.deepEqual(
    outcomes.map(({ key, attemptIds, reviewVerdict, reverted, verifiedCompletions }) => ({
      key,
      attemptIds,
      reviewVerdict,
      reverted,
      verifiedCompletions,
    })),
    [
      {
        key: repo + '#5',
        attemptIds: [homeKey + '|home'],
        reviewVerdict: 'approved',
        reverted: null,
        verifiedCompletions: 1,
      },
      {
        key: otherRepo + '#5',
        attemptIds: [otherKey + '|other'],
        reviewVerdict: 'blocked',
        reverted: true,
        verifiedCompletions: 0,
      },
    ],
  );
});

test('a confirmed revert of a human merge removes completion credit after a ledger restart', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const humanJobKey = repo + '#8:ai:ready';
  store.add(job({ key: humanJobKey, merged_at: NOW - 100 }));
  store.recordAttempt(attempt({ jobKey: humanJobKey, issue: 8, pullRequest: 80, conversationId: 'human-delivery' }));
  store.reverts.push({
    repository: repo,
    number: 80,
    issue: 8,
    sha: 'human-merge-sha',
    state: 'merged',
    revert: 81,
    at: NOW,
  });

  await store.persist(NOW);
  const reloaded = new JobStore(join(dir, 'jobs.json'), { error() {} });
  await reloaded.load();
  const [outcome] = attemptOutcomes(reloaded, NOW);
  assert.equal(outcome.key, repo + '#8');
  assert.deepEqual(outcome.pullRequests, [80]);
  assert.deepEqual(outcome.attemptIds, [humanJobKey + '|human-delivery']);
  assert.equal(outcome.merged, true);
  assert.equal(outcome.reverted, true);
  assert.equal(outcome.verifiedCompletions, 0);

  reloaded.merges.push(merge({ number: 90, branch: 'ai/issue-8', merged_at: NOW + 100 }));
  const redelivered = attemptOutcomes(reloaded, NOW + 100)[0];
  assert.equal(redelivered.reverted, null);
  assert.equal(redelivered.verifiedCompletions, 1);
});

test('a revert of an older linked agent merge does not remove a later human merge credit', () => {
  const humanJobKey = repo + '#8:ai:ready';
  store.add(job({ key: humanJobKey, merged_at: NOW - 50 }));
  store.merges.push(merge({ number: 80, branch: 'ai/issue-8', merged_at: NOW - 100 }));
  store.reverts.push({
    repository: repo,
    number: 80,
    issue: 8,
    sha: 'older-agent-merge-sha',
    state: 'merged',
    revert: 81,
    at: NOW,
  });

  const [outcome] = attemptOutcomes(store, NOW);
  assert.equal(outcome.merged, true);
  assert.equal(outcome.mergedAt, NOW - 50);
  assert.equal(outcome.reverted, null);
  assert.equal(outcome.verifiedCompletions, 1);
});

test('a confirmed agent revert at the human merge timestamp still removes completion credit', () => {
  const humanJobKey = repo + '#8:ai:ready';
  store.add(job({ key: humanJobKey, merged_at: NOW - 50 }));
  store.merges.push(merge({ number: 80, branch: 'ai/issue-8', merged_at: NOW - 50, reverted_by: 81 }));

  const [outcome] = attemptOutcomes(store, NOW);
  assert.equal(outcome.reverted, true);
  assert.equal(outcome.verifiedCompletions, 0);
});

test('ambiguous historic reverts do not override the human merge outcome', () => {
  store.add(job({ key: repo + '#8:ai:ready', merged_at: NOW - 50 }));
  for (const number of [80, 90]) {
    store.reverts.push({
      repository: repo,
      number,
      issue: 8,
      sha: 'historic-' + number,
      state: 'merged',
      revert: number + 1,
      at: NOW,
    });
  }

  const [outcome] = attemptOutcomes(store, NOW);
  assert.equal(outcome.reverted, null);
  assert.equal(outcome.verifiedCompletions, 1);
});

test('a human record at the same timestamp preserves the latest known PR tie-breaker', () => {
  const humanJobKey = repo + '#8:ai:ready';
  store.add(job({ key: humanJobKey, merged_at: NOW - 50 }));
  store.merges.push(
    merge({ number: 80, branch: 'ai/issue-8', merged_at: NOW - 50 }),
    merge({ number: 90, branch: 'ai/issue-8', merged_at: NOW - 50 }),
  );
  store.reverts.push({
    repository: repo,
    number: 80,
    issue: 8,
    sha: 'earlier-pr',
    state: 'merged',
    revert: 81,
    at: NOW,
  });

  const [outcome] = attemptOutcomes(store, NOW);
  assert.equal(outcome.reverted, null);
  assert.equal(outcome.verifiedCompletions, 1);
});

test('same-timestamp merges use the higher PR number regardless of replay order', () => {
  const lower = merge({ number: 50, reverted_by: 52 });
  const higher = merge({ number: 51 });
  store.merges.push(lower, higher);
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.deepEqual(outcomes[0].pullRequests, [50, 51]);
  assert.equal(outcomes[0].reverted, null);
  assert.equal(outcomes[0].verifiedCompletions, 1);
  store.merges.reverse();
  assert.deepEqual(attemptOutcomes(store, NOW), outcomes);
});

test('main-red attempts join by repository and original PR without creating a synthetic issue', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const started = (repository, pull) =>
    attempt({
      repository,
      jobKey: repository + '!pr' + pull + ':main:red:abcdef01',
      issue: pull,
      pullRequest: null,
      route: 'main:red',
      workflowKind: 'main_red',
      conversationId: 'revert-run',
    });
  const retained = [started(repo, 50), started('owner/other', 50), started(repo, 80)];
  for (const row of retained) store.recordAttempt(row);
  store.merges.push(merge());
  const before = attemptOutcomes(store, NOW);
  assert.deepEqual(
    before.map(({ key, attemptIds, verifiedCompletions }) => [key, attemptIds, verifiedCompletions]),
    [[repo + '#5', [repo + '!pr50:main:red:abcdef01|revert-run'], 1]],
  );
  assert.equal(store.listAttempts(NOW).length, 3);

  // The disabled-retries metadata remains evidence about the exact PR but its
  // issue: 0 sentinel must not add another issue to the cohort.
  const revert = { repository: repo, number: 50, issue: 0, sha: 'abc', state: 'merged', revert: 51, at: NOW };
  store.reverts.push(revert, { ...revert });
  const confirmed = attemptOutcomes(store, NOW);
  assert.deepEqual(confirmed, [{ ...before[0], reverted: true, verifiedCompletions: 0 }]);
  await store.persist(NOW);
  const loaded = new JobStore(store.file);
  await loaded.load();
  assert.deepEqual(attemptOutcomes(loaded, NOW), confirmed);
  assert.equal(loaded.listAttempts(NOW).length, 3);
});

test('(r) several attempts and review rounds for one issue make one outcome with the latest verdict and every attempt id', () => {
  store.recordAttempt(
    attempt({
      conversationId: 'c1',
      pullRequest: 50,
      round: 0,
      startedAt: NOW - 3 * DAY,
      reviewVerdict: 'changes_requested',
    }),
  );
  store.recordAttempt(
    attempt({ conversationId: 'c2', pullRequest: 50, round: 1, startedAt: NOW - 2 * DAY, reviewVerdict: null }),
  );
  store.recordAttempt(
    attempt({ conversationId: 'c3', pullRequest: 50, round: 2, startedAt: NOW - DAY, reviewVerdict: 'approved' }),
  );
  store.merges.push(merge());
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].reviewVerdict, 'approved');
  assert.deepEqual(outcomes[0].attemptIds, [repo + '#5:ai:ready|c1', repo + '#5:ai:ready|c2', repo + '#5:ai:ready|c3']);
  assert.equal(outcomes[0].verifiedCompletions, 1);
});
test('(r2) the latest null verdict does not erase an earlier verdict', () => {
  store.recordAttempt(
    attempt({ conversationId: 'c1', pullRequest: 50, startedAt: NOW - 3 * DAY, reviewVerdict: 'changes_requested' }),
  );
  store.recordAttempt(
    attempt({ conversationId: 'c2', pullRequest: 50, startedAt: NOW - 2 * DAY, reviewVerdict: null }),
  );
  store.recordAttempt(attempt({ conversationId: 'c3', pullRequest: 50, startedAt: NOW - DAY, reviewVerdict: null }));
  store.merges.push(merge());
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].reviewVerdict, 'changes_requested');
  assert.equal(outcomes[0].attemptIds.length, 3);
});
test('(s) the same merge and revert records pushed twice still make one outcome and do not change verifiedCompletions', () => {
  store.recordAttempt(attempt());
  const mergeRecord = merge();
  const revertRecord = { repository: repo, number: 50, issue: 5, sha: 'abc', state: 'merged', revert: 51, at: NOW };
  store.merges.push(mergeRecord);
  store.reverts.push(revertRecord);
  const single = attemptOutcomes(store, NOW);
  store.merges.push(mergeRecord);
  store.reverts.push(revertRecord);
  const duplicated = attemptOutcomes(store, NOW);
  assert.deepEqual(duplicated, single);
  assert.equal(duplicated.length, 1);
  assert.deepEqual(duplicated[0].pullRequests, [50]);
  assert.equal(duplicated[0].reverted, true);
  assert.equal(duplicated[0].verifiedCompletions, 0);
});
test('(t) a merged revert with reopened, a later re-delivery, and a second revert move verifiedCompletions 1 to 0', () => {
  store.recordAttempt(attempt());
  store.merges.push(merge());
  store.reverts.push({
    repository: repo,
    number: 50,
    issue: 5,
    sha: 'abc',
    state: 'merged',
    revert: 51,
    reopened: true,
    at: NOW,
  });
  let outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes[0].reverted, true);
  assert.equal(outcomes[0].reopened, true);
  assert.equal(outcomes[0].verifiedCompletions, 0);
  store.merges.push(merge({ number: 60, sha: 'def', merged_at: NOW + 1000 }));
  outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.deepEqual(outcomes[0].pullRequests, [50, 60]);
  assert.equal(outcomes[0].verifiedCompletions, 1);
  assert.equal(outcomes[0].reopened, true);
  assert.equal(outcomes[0].reverted, null);
  store.reverts.push({
    repository: repo,
    number: 60,
    issue: 5,
    sha: 'def',
    state: 'merged',
    revert: 61,
    at: NOW + 2000,
  });
  outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].reverted, true);
  assert.equal(outcomes[0].reopened, true);
  assert.equal(outcomes[0].verifiedCompletions, 0);
});
test('(u) a revert with state started is not confirmed and an absent reopened stays null', () => {
  store.recordAttempt(attempt());
  store.merges.push(merge());
  store.reverts.push({ repository: repo, number: 50, issue: 5, sha: 'abc', state: 'started', at: NOW });
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].reverted, null);
  assert.equal(outcomes[0].reopened, null);
  assert.equal(outcomes[0].verifiedCompletions, 1);
});
test('(u2) a merged revert without a reopened flag does not credit a reopen', () => {
  store.recordAttempt(attempt());
  store.merges.push(merge());
  store.reverts.push({ repository: repo, number: 50, issue: 5, sha: 'abc', state: 'merged', revert: 51, at: NOW });
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes[0].reverted, true);
  assert.equal(outcomes[0].reopened, null);
  assert.equal(outcomes[0].verifiedCompletions, 0);
});
test('(v) an attempt linked only to an unrelated pull request makes no outcome', () => {
  store.recordAttempt(attempt({ issue: null, pullRequest: 99, reviewVerdict: 'approved', conversationId: 'c99' }));
  assert.deepEqual(attemptOutcomes(store, NOW), []);
});
test('(v2) an unrelated pull request does not join or credit an outcome made by a merge', () => {
  store.recordAttempt(attempt({ issue: null, pullRequest: 99, reviewVerdict: 'approved', conversationId: 'c99' }));
  store.merges.push(merge());
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.deepEqual(outcomes[0].pullRequests, [50]);
  assert.deepEqual(outcomes[0].attemptIds, []);
  assert.equal(outcomes[0].reviewVerdict, null);
});
test('(w) attempt terminalReason and finishedAt never change merged or verifiedCompletions', () => {
  for (const terminalReason of ['failed', 'done', null]) {
    store.recordAttempt(
      attempt({
        conversationId: 'c-' + String(terminalReason),
        terminalReason,
        startedAt: NOW - DAY,
        finishedAt: NOW - DAY + 1000,
      }),
    );
  }
  store.recordAttempt(
    attempt({
      conversationId: 'late-failed',
      terminalReason: 'failed',
      startedAt: NOW + 5000,
      finishedAt: NOW + 6000,
    }),
  );
  store.merges.push(merge());
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].merged, true);
  assert.equal(outcomes[0].mergedAt, NOW);
  assert.equal(outcomes[0].verifiedCompletions, 1);
  assert.equal(outcomes[0].attemptIds.length, 4);
});
test('(x) two repositories with the same issue number make two outcomes with different keys', () => {
  const other = 'other/world';
  store.recordAttempt(attempt({ conversationId: 'c1' }));
  store.recordAttempt(attempt({ conversationId: 'c1', repository: other, jobKey: other + '#5:ai:ready' }));
  store.merges.push(merge());
  store.merges.push(merge({ repository: other, number: 70 }));
  const outcomes = attemptOutcomes(store, NOW);
  assert.equal(outcomes.length, 2);
  assert.deepEqual(
    outcomes.map((outcome) => outcome.key),
    ['other/world#5', 'owner/hello#5'],
  );
  assert.notEqual(outcomes[0].key, outcomes[1].key);
  assert.deepEqual(outcomes[0].pullRequests, [70]);
  assert.deepEqual(outcomes[1].pullRequests, [50]);
  assert.equal(outcomes[0].verifiedCompletions, 1);
  assert.equal(outcomes[1].verifiedCompletions, 1);
});
test('(y) a restart round trip through the ledger file reproduces attemptOutcomes and calling it twice leaves the store facts unchanged', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const file = join(dir, 'jobs.json');
  store.recordAttempt(
    attempt({
      conversationId: 'c1',
      pullRequest: 50,
      startedAt: NOW - 2 * DAY,
      finishedAt: NOW - 2 * DAY + 1000,
      reviewVerdict: 'approved',
    }),
  );
  store.recordAttempt(
    attempt({ conversationId: 'c2', pullRequest: 50, startedAt: NOW - DAY, finishedAt: NOW - DAY + 1000 }),
  );
  store.recordAttempt(attempt({ conversationId: 'c3', issue: 6, jobKey: repo + '#6:ai:ready' }));
  store.merges.push(merge({ number: 60, sha: 'def', merged_at: NOW + 1000 }));
  store.reverts.push({
    repository: repo,
    number: 50,
    issue: 5,
    sha: 'abc',
    state: 'merged',
    revert: 51,
    reopened: true,
    at: NOW,
  });
  const attemptsBefore = structuredClone(store.attempts);
  const mergesBefore = structuredClone(store.merges);
  const revertsBefore = structuredClone(store.reverts);
  const before = attemptOutcomes(store, NOW);
  const beforeAgain = attemptOutcomes(store, NOW);
  assert.deepEqual(beforeAgain, before);
  assert.deepEqual(store.attempts, attemptsBefore);
  assert.deepEqual(store.merges, mergesBefore);
  assert.deepEqual(store.reverts, revertsBefore);
  await store.persist(NOW);
  const reloaded = new JobStore(file, { error() {} });
  await reloaded.load();
  assert.deepEqual(attemptOutcomes(reloaded, NOW), before);
  assert.deepEqual(attemptOutcomes(reloaded, NOW), before);
});
