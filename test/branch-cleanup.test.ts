// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BranchCleanup } from '#src/agent/branch-cleanup.js';

const logger = { error() {}, warn() {}, info() {}, debug() {} };
const REPO = 'owner/hello';

function pr(number, head, { merged = true, state = 'closed', repo = REPO } = {}) {
  return { number, state, merged, head: { ref: head, sha: 'abc', repo: { full_name: repo } } };
}

// A forge with the given closed pull requests, issue states and open pulls per branch. Every call is recorded.
function fakeForge({ pulls = [], issues = {}, openOnBranch = [], gone = [], syncFails = false } = {}) {
  const calls = [];
  return {
    calls,
    async listPulls(repository, options) {
      calls.push(['listPulls', options.page]);
      return options.page === 1 ? pulls : [];
    },
    async pullsByHead(repository, head) {
      calls.push(['pullsByHead', head]);
      return openOnBranch.includes(head) ? [{ state: 'open' }] : [{ state: 'closed' }];
    },
    async getIssue(repository, number) {
      calls.push(['getIssue', number]);
      return { number, state: issues[number] ?? 'closed' };
    },
    async syncMirrors(repository) {
      calls.push(['syncMirrors', repository]);
      if (syncFails) throw new Error('HTTP 500');
    },
    async removeBranch(repository, branch) {
      calls.push(['removeBranch', branch]);
      if (gone.includes(branch)) return 'gone';
      return 'deleted';
    },
  };
}

function cleanup(forge, { minutes = 60, jobs = [], dryRun = false, repos = [REPO] } = {}) {
  return new BranchCleanup({
    config: {
      branchCleanupMinutes: minutes,
      allowedRepos: new Set(repos),
      dryRun,
      dryRunRepos: new Set(),
    },
    forge,
    jobs: { list: () => jobs },
    logger,
    now: () => 0,
  });
}

const removed = (forge) => forge.calls.filter((call) => call[0] === 'removeBranch').map((call) => call[1]);

test('branch cleanup: the branch of a merged agent pull request is deleted', async () => {
  const forge = fakeForge({ pulls: [pr(1408, 'ai/issue-506')], issues: { 506: 'closed' } });
  await cleanup(forge).sweep(0);
  assert.deepEqual(removed(forge), ['ai/issue-506']);
});

test('branch cleanup: a revert branch of a merged revert pull request is deleted', async () => {
  const forge = fakeForge({ pulls: [pr(1500, 'ai/revert-1500')] });
  await cleanup(forge).sweep(0);
  assert.deepEqual(removed(forge), ['ai/revert-1500']);
});

test('branch cleanup: with BRANCH_CLEANUP_MINUTES=0 nothing is read or deleted', async () => {
  const forge = fakeForge({ pulls: [pr(1408, 'ai/issue-506')] });
  await cleanup(forge, { minutes: 0 }).sweep(0);
  assert.equal(forge.calls.length, 0);
});

test('branch cleanup: a closed pull request that was not merged keeps its branch', async () => {
  const forge = fakeForge({ pulls: [pr(1408, 'ai/issue-506', { merged: false })] });
  await cleanup(forge).sweep(0);
  assert.deepEqual(removed(forge), []);
});

test('branch cleanup: a branch that is not an agent branch is never touched', async () => {
  const forge = fakeForge({ pulls: [pr(7, 'feature/x')] });
  await cleanup(forge).sweep(0);
  assert.deepEqual(removed(forge), []);
});

test('branch cleanup: a fork branch with an agent name is never deleted in this repository', async () => {
  const forge = fakeForge({ pulls: [pr(9, 'ai/issue-506', { repo: 'someone/fork' })] });
  await cleanup(forge).sweep(0);
  assert.deepEqual(removed(forge), []);
});

test('branch cleanup: a branch with an open pull request is kept', async () => {
  const forge = fakeForge({ pulls: [pr(1408, 'ai/issue-506')], openOnBranch: ['ai/issue-506'] });
  await cleanup(forge).sweep(0);
  assert.deepEqual(removed(forge), []);
});

test('branch cleanup: a branch whose ticket is still open is kept', async () => {
  const forge = fakeForge({ pulls: [pr(1408, 'ai/issue-506')], issues: { 506: 'open' } });
  await cleanup(forge).sweep(0);
  assert.deepEqual(removed(forge), []);
});

test('branch cleanup: a job that is queued for the ticket keeps the branch', async () => {
  const job = {
    key: REPO + '#506:ci:success:abc',
    status: 'queued',
    event: { repository: { full_name: REPO }, pull_request: { number: 1408 } },
  };
  const forge = fakeForge({ pulls: [pr(1408, 'ai/issue-506')] });
  await cleanup(forge, { jobs: [job] }).sweep(0);
  assert.deepEqual(removed(forge), []);
});

test('branch cleanup: a dry run deletes nothing but reports what it would delete', async () => {
  const forge = fakeForge({ pulls: [pr(1408, 'ai/issue-506')] });
  await cleanup(forge, { dryRun: true }).sweep(0);
  assert.deepEqual(removed(forge), []);
});

test('branch cleanup: a branch that is already gone is not an error', async () => {
  const forge = fakeForge({ pulls: [pr(1408, 'ai/issue-506')], gone: ['ai/issue-506'] });
  await cleanup(forge).sweep(0);
  assert.deepEqual(removed(forge), ['ai/issue-506']);
});

test('branch cleanup: a second sweep inside the interval reads nothing', async () => {
  const forge = fakeForge({ pulls: [pr(1408, 'ai/issue-506')] });
  const sweeper = cleanup(forge, { minutes: 60 });
  await sweeper.sweep(0);
  const before = forge.calls.length;
  await sweeper.sweep(30 * 60000);
  assert.equal(forge.calls.length, before);
});

test('branch cleanup: a forge without removeBranch does nothing', async () => {
  const forge = fakeForge({ pulls: [pr(1408, 'ai/issue-506')] });
  delete forge.removeBranch;
  await cleanup(forge).sweep(0);
  assert.equal(
    forge.calls.some((call) => call[0] === 'listPulls'),
    false,
  );
});

const synced = (forge) => forge.calls.filter((call) => call[0] === 'syncMirrors').length;

test('branch cleanup: the mirrors are synced once after the branches were deleted', async () => {
  const forge = fakeForge({ pulls: [pr(1408, 'ai/issue-506'), pr(1500, 'ai/revert-1500')] });
  await cleanup(forge).sweep(0);
  assert.deepEqual(removed(forge), ['ai/issue-506', 'ai/revert-1500']);
  assert.equal(synced(forge), 1);
});

test('branch cleanup: a sweep that deletes nothing does not sync the mirrors', async () => {
  const forge = fakeForge({ pulls: [pr(7, 'feature/x')] });
  await cleanup(forge).sweep(0);
  assert.equal(synced(forge), 0);
});

test('branch cleanup: a dry run does not sync the mirrors', async () => {
  const forge = fakeForge({ pulls: [pr(1408, 'ai/issue-506')] });
  await cleanup(forge, { dryRun: true }).sweep(0);
  assert.equal(synced(forge), 0);
});

test('branch cleanup: a refused mirror sync does not stop the sweep', async () => {
  const forge = fakeForge({ pulls: [pr(1408, 'ai/issue-506')], syncFails: true });
  await cleanup(forge).sweep(0);
  assert.deepEqual(removed(forge), ['ai/issue-506']);
  assert.equal(synced(forge), 1);
});

test('branch cleanup: a forge without syncMirrors still deletes the branches', async () => {
  const forge = fakeForge({ pulls: [pr(1408, 'ai/issue-506')] });
  delete forge.syncMirrors;
  await cleanup(forge).sweep(0);
  assert.deepEqual(removed(forge), ['ai/issue-506']);
});
