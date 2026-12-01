// @ts-nocheck -- replay fixture follows the neighbouring epic tests' loose fixtures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EpicGaps } from '../src/agent/epic-gaps.ts';

const make = (job) => {
  const event = { repository: { full_name: 'owner/repo' }, issue: { number: 9 } };
  const jobs = { epicGaps: new Map(), list: () => [job] };
  const calls = [];
  const gaps = new EpicGaps({ forgejo: true, routes: new Map(), epicGapReplan: 1 }, jobs, {
    getIssue: async () => { calls.push('issue'); return { state: 'open' }; },
    branchTip: async () => { calls.push('branch'); return 'head'; },
    listComments: async () => { calls.push('comments'); return [{ created_at: new Date().toISOString(), user: { login: 'agent' }, body: 'Not met: criterion' }]; },
    agentLogin: async () => 'agent'
  }, { error() {} }, () => Date.now(), { hand: async (...args) => calls.push(['hand', ...args]), created: () => [], isPlanner: () => false, startReview: async () => false });
  job.event = event;
  return { gaps, jobs, calls };
};

test('clone-failed queued epic review is not checkable regardless of reviewer Not met comment', async () => {
  const job = { infra_kind: 'clone', status: 'queued' };
  const t = make(job);
  assert.equal(await t.gaps.review(job), 'not_checkable');
  assert.equal(t.jobs.epicGaps.size, 0);
  assert.deepEqual(t.calls, []);
});

test('real Not met review without infrastructure failure still records a gap', async () => {
  const job = { status: 'done', started: Date.now() };
  const t = make(job);
  // No planner label means the ordinary review path records and hands its actual gap to a human.
  assert.equal(await t.gaps.review(job), 'handed');
  assert.equal(t.jobs.epicGaps.size, 1);
});
