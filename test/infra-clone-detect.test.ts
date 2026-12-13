// @ts-nocheck -- fixtures and fakes follow the direct dispatcher tests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectCloneFailure } from '../src/agent/infra-failure.ts';

const started = Date.parse('2026-11-30T20:00:00Z');
const repository = 'owner/repo';
const job = {
  key: repository + '#91:ai:ready',
  started,
  conversation_id: 'conv-91',
  event: { repository: { full_name: repository }, issue: { number: 91 } },
};
const failedClone = {
  user: { login: 'openhands' },
  created_at: new Date(started + 1_000).toISOString(),
  body: "fatal: could not read Username for 'https://x' ... git clone failed",
};

function fixture(comments = [failedClone]) {
  const reports = [];
  const reads = [];
  const logs = [];
  const host = {
    config: { forgeAccess: {} },
    now: () => started + 2_000,
    logger: { error: (...args) => logs.push(args) },
    forge: {
      agentLogin: async () => 'openhands',
      listComments: async (...args) => {
        reads.push(args);
        return comments;
      },
    },
    reportCloneFailure: async (...args) => {
      reports.push(args);
      return false;
    },
  };
  return { host, reports, reads, logs };
}

test('a fresh clone failure from the agent reports once without carrying comment text', async () => {
  const { host, reports, reads } = fixture([failedClone, failedClone]);
  assert.equal(await detectCloneFailure(host, job), true);
  assert.deepEqual(reads, [[repository, 91, 50, 'issue']]);
  assert.deepEqual(reports, [[{ class: 'auth_failed', repository, conversation: 'conv-91' }, repository]]);
});

test('a review reads conversation comments on its pull request', async () => {
  const { host, reports, reads } = fixture();
  const review = { ...job, event: { ...job.event, pull_request: { number: 92 } } };
  assert.equal(await detectCloneFailure(host, review), true);
  assert.deepEqual(reads, [[repository, 92, 50, 'pull']]);
  assert.equal(reports.length, 1);
});

test('a clone failure written by another login does not count', async () => {
  const { host, reports } = fixture([{ ...failedClone, user: { login: 'someone-else' } }]);
  assert.equal(await detectCloneFailure(host, job), false);
  assert.deepEqual(reports, []);
});

test('a clone failure written before this run started does not count', async () => {
  const { host, reports } = fixture([{ ...failedClone, created_at: new Date(started - 1).toISOString() }]);
  assert.equal(await detectCloneFailure(host, job), false);
  assert.deepEqual(reports, []);
});

for (const method of ['agentLogin', 'listComments']) {
  test(`a failed ${method} read logs no forge data and does not report`, async () => {
    const { host, reports, logs } = fixture();
    host.forge[method] = async () => {
      throw new Error(failedClone.body);
    };
    assert.equal(await detectCloneFailure(host, job), false);
    assert.deepEqual(reports, []);
    assert.equal(logs.length, 1);
    assert.doesNotMatch(JSON.stringify(logs), /https:\/\/x|git clone failed/);
  });
}
