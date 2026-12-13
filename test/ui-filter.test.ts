import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesFilter } from '../ui/src/ticket-filter.ts';
import type { Issue } from '../ui/src/types.ts';

const ticket: Issue = {
  issue: 'owner/repo#12',
  issue_url: null,
  title: 'Needs review',
  pr: 34,
  pr_url: null,
  rounds: 2,
  state: 'rounds used up',
  runs: [],
};

test('the human filter uses the waiting list and excludes closed tickets', () => {
  const waitingForHuman = new Set(['owner/repo#12']);
  assert.equal(matchesFilter(ticket, 'human', waitingForHuman), true);
  assert.equal(matchesFilter({ ...ticket, issue: 'owner/repo#13' }, 'human', waitingForHuman), false);
  assert.equal(matchesFilter({ ...ticket, closed: true }, 'human', waitingForHuman), false);
});

test('the open and closed filters separate tickets by their closed state', () => {
  assert.equal(matchesFilter(ticket, 'all', new Set()), true);
  assert.equal(matchesFilter({ ...ticket, closed: true }, 'all', new Set()), false);
  assert.equal(matchesFilter({ ...ticket, closed: true }, 'closed', new Set()), true);
  assert.equal(matchesFilter(ticket, 'closed', new Set()), false);
});

test('the active filter includes running and queued runs only', () => {
  const run = {
    label: 'ai:ready',
    kind: 'review',
    status: 'running',
    conversation: null,
    pr: null,
    started: null,
    finished: null,
    cost: null,
  };
  assert.equal(matchesFilter({ ...ticket, runs: [run] }, 'active', new Set()), true);
  assert.equal(matchesFilter({ ...ticket, runs: [{ ...run, status: 'queued' }] }, 'active', new Set()), true);
  assert.equal(matchesFilter({ ...ticket, runs: [{ ...run, status: 'done' }] }, 'active', new Set()), false);
  assert.equal(matchesFilter({ ...ticket, runs: [run], closed: true }, 'active', new Set()), false);
});

test('the waiting filter matches waiting and human states case-insensitively', () => {
  assert.equal(matchesFilter({ ...ticket, state: 'Waiting behind stuck #34' }, 'waiting', new Set()), true);
  assert.equal(matchesFilter({ ...ticket, state: 'WAITING FOR A HUMAN' }, 'waiting', new Set()), true);
  assert.equal(matchesFilter({ ...ticket, state: 'worker running' }, 'waiting', new Set()), false);
  assert.equal(matchesFilter({ ...ticket, state: 'waiting', closed: true }, 'waiting', new Set()), false);
});

test('human issue matching is case-insensitive and accepts only open tickets', () => {
  assert.equal(
    matchesFilter({ ...ticket, issue: 'OWNER/REPO#12' }, 'human', new Set(['owner/repo#12'])),
    true,
  );
  assert.equal(
    matchesFilter({ ...ticket, issue: 'Owner/Repo#12' }, 'human', new Set(['OWNER/REPO#12'])),
    false,
  );
});
