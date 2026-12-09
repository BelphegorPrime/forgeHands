// @ts-nocheck -- fixtures follow test/ledger-file.test.ts, whose loose typing is deliberate.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attemptOutcomes } from '../src/agent/attempt-outcomes.ts';
import { JobStore } from '../src/store/jobs.ts';

const DAY = 86400000;
const NOW = 1_700_000_000_000;
const repo = 'owner/hello';
let dir;
let store;

const attempt = (over = {}) => ({ schemaVersion: 1, jobKey: repo + '#5:ai:ready', conversationId: 'c1', repository: repo, issue: 5, pullRequest: null, route: 'ai:ready', profile: 'smart', tier: 'smart', workflowKind: 'issue', workflowStage: 'work', round: 0, retry: 0, queuedAt: null, startedAt: NOW - DAY, finishedAt: NOW - DAY + 1000, terminalReason: null, infrastructureKind: null, requestedModel: null, actualModel: null, actualProvider: null, tokens: null, costAmount: null, costCurrency: null, reviewVerdict: null, ...over });
const merge = (over = {}) => ({ repository: repo, number: 50, branch: 'ai/issue-5', sha: 'abc', merged_at: NOW, two_keys: false, ...over });
const job = (over = {}) => ({ key: repo + '#8:ai:ready', label: 'ai:ready', event: { type: 'issues.labeled', label: 'ai:ready', repository: { full_name: repo }, issue: { number: 8, title: 'T', body: '', labels: [] }, sender: { login: 'marcel' } }, status: 'done', created: NOW - DAY, finished: NOW - DAY, merged_at: NOW, merged_by: 'human', ...over });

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
  assert.deepEqual(first.map((outcome) => outcome.key), ['owner/hello#5', 'owner/hello#6', 'owner/hello#8']);
  assert.deepEqual(second, first);
  assert.deepEqual(store.merges, mergesBefore);
  assert.deepEqual(store.reverts, revertsBefore);
});
