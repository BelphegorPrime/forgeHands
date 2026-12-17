// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CiOutcomes } from '#src/agent/ci-outcome.js';

const logger = { error() {}, warn() {}, info() {}, debug() {} };

// One agent pull request on ai/issue-506 whose green run just ended.
const event = {
  type: 'action_run_success',
  repository: { full_name: 'owner/hello' },
  pull_request: { number: 1408 },
  ci: { commit_sha: 'abcdef0123456789' },
};

function fakeForge({ ticketState = 'closed', head = 'ai/issue-506', ticketError = false } = {}) {
  const calls = [];
  return {
    calls,
    async getPull(repository, number) {
      calls.push(['getPull', number]);
      return { number, state: 'open', merged: false, head: { ref: head, sha: 'abcdef0123456789' } };
    },
    async getIssue(repository, number) {
      calls.push(['getIssue', number]);
      if (ticketError) throw new Error('forge down');
      return { number, state: ticketState };
    },
    async addComment(repository, number, text) {
      calls.push(['addComment', number, text]);
    },
    async closePull(repository, number) {
      calls.push(['closePull', number]);
    },
  };
}

function outcomes(forge, { closePull = true, dryRun = false } = {}) {
  const config = {
    forgeAccess: true,
    closePullOnClosedTicket: closePull,
    dryRun,
    dryRunRepos: new Set(),
  };
  return new CiOutcomes({
    config,
    forge,
    jobs: { infraRetries: () => 0, persist: async () => {} },
    logger,
    now: () => 0,
    merger: {},
    notifier: {},
    runLifecycle: {},
    issueKey: () => 'owner/hello#506',
    noteTicket() {},
    roundLimit: () => 1,
    handoverDeps: () => ({}),
  });
}

test('closed ticket: a ci event of an open pull request whose ticket is closed is stale and starts no run', async () => {
  const forge = fakeForge({ ticketState: 'closed' });
  assert.equal(await outcomes(forge).isStale(event), true);
  assert.deepEqual(
    forge.calls.find((call) => call[0] === 'getIssue'),
    ['getIssue', 506],
  );
});

test('closed ticket: with the ticket still open the run starts as before', async () => {
  const forge = fakeForge({ ticketState: 'open' });
  assert.equal(await outcomes(forge).isStale(event), false);
});

test('closed ticket: an unreadable ticket does not stop a run', async () => {
  const forge = fakeForge({ ticketError: true });
  assert.equal(await outcomes(forge).isStale(event), false);
});

test('closed ticket: a pull request that is not an agent branch has no ticket to check', async () => {
  const forge = fakeForge({ head: 'feature/x', ticketState: 'closed' });
  assert.equal(await outcomes(forge).isStale(event), false);
  assert.equal(
    forge.calls.some((call) => call[0] === 'getIssue'),
    false,
  );
});

test('closed ticket: the pull request of a closed ticket is closed with a comment', async () => {
  const forge = fakeForge({ ticketState: 'closed' });
  await outcomes(forge).endPullOfClosedTicket(event);
  const names = forge.calls.map((call) => call[0]);
  assert.deepEqual(names.slice(-2), ['addComment', 'closePull']);
  assert.equal(forge.calls.find((call) => call[0] === 'closePull')[1], 1408);
});

test('closed ticket: with CLOSE_PULL_ON_CLOSED_TICKET=0 the pull request stays open', async () => {
  const forge = fakeForge({ ticketState: 'closed' });
  await outcomes(forge, { closePull: false }).endPullOfClosedTicket(event);
  assert.equal(
    forge.calls.some((call) => call[0] === 'closePull'),
    false,
  );
});

test('closed ticket: a dry run logs the close and writes nothing', async () => {
  const forge = fakeForge({ ticketState: 'closed' });
  await outcomes(forge, { dryRun: true }).endPullOfClosedTicket(event);
  assert.equal(
    forge.calls.some((call) => call[0] === 'closePull' || call[0] === 'addComment'),
    false,
  );
});

test('closed ticket: an open ticket leaves its pull request open', async () => {
  const forge = fakeForge({ ticketState: 'open' });
  await outcomes(forge).endPullOfClosedTicket(event);
  assert.equal(
    forge.calls.some((call) => call[0] === 'closePull'),
    false,
  );
});
