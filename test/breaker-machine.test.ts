// The breaker lifecycle on its own: a record, a time and a timing, no ledger.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  abandonTrial,
  type BreakerCore,
  type BreakerTiming,
  claimTrial,
  close,
  confirmTrial,
  normalize,
  releaseClaim,
  reopen,
  settleTrial,
  trip,
} from '../src/agent/breaker-machine.ts';

const timing: BreakerTiming = { windowMs: 1000, holdMs: 500, trialMs: 200 };
const T = 10_000;

const closed = (over: Partial<BreakerCore> = {}): BreakerCore => ({
  state: 'closed',
  opened_at: null,
  retry_at: null,
  trial: null,
  failures: [],
  ...over,
});
const open = (over: Partial<BreakerCore> = {}): BreakerCore =>
  closed({ state: 'open', opened_at: T, retry_at: T + timing.holdMs, ...over });
const halfOpen = (over: Partial<BreakerCore> = {}): BreakerCore => open({ state: 'half_open', ...over });
const trial = (over = {}) => ({
  owner: 'o/r#1:ai:ready',
  conversation: null,
  started: T,
  deadline: T + timing.trialMs,
  ...over,
});

test('failures older than the window are dropped, newer ones are kept', () => {
  const record = closed({ failures: [{ at: T - 1001 }, { at: T - 1000 }, { at: T - 1 }] });
  assert.equal(normalize(record, T, timing), true);
  assert.deepEqual(record.failures, [{ at: T - 1000 }, { at: T - 1 }]);
  assert.equal(normalize(record, T, timing), false);
});

test('a failure from the future or without a finite time does not count', () => {
  const record = closed({ failures: [{ at: T + 1 }, { at: Number.NaN }, { at: T }] });
  normalize(record, T, timing);
  assert.deepEqual(record.failures, [{ at: T }]);
});

test('a closed record sheds stale incident fields but keeps counting failures', () => {
  const record = closed({ opened_at: 1, retry_at: 2, trial: trial(), failures: [{ at: T }] });
  assert.equal(normalize(record, T, timing), true);
  assert.deepEqual(record, closed({ failures: [{ at: T }] }));
});

test('an open record holds until the hold ends and then goes half-open', () => {
  const record = open();
  assert.equal(normalize(record, T + timing.holdMs - 1, timing), false);
  assert.equal(record.state, 'open');
  assert.equal(normalize(record, T + timing.holdMs, timing), true);
  assert.equal(record.state, 'half_open');
});

test('an open record without a hold gets one from when it opened, and a stray trial is dropped', () => {
  const record = open({ retry_at: null, trial: trial() });
  normalize(record, T + 1, timing);
  assert.equal(record.retry_at, T + timing.holdMs);
  assert.equal(record.trial, null);
});

test('a half-open record whose trial passed its deadline reopens with a fresh hold', () => {
  const record = halfOpen({ trial: trial() });
  assert.equal(normalize(record, T + timing.trialMs, timing), true);
  assert.equal(record.state, 'open');
  assert.equal(record.trial, null);
  assert.equal(record.retry_at, T + timing.trialMs + timing.holdMs);
});

test('a half-open trial that cannot be trusted reopens: owner, conversation, start in the future, deadline too far', () => {
  for (const bad of [
    trial({ owner: 'has space' }),
    trial({ conversation: 'has space' }),
    trial({ started: T + 50 }),
    trial({ deadline: T + timing.trialMs + 1 }),
  ]) {
    const record = halfOpen({ trial: bad });
    assert.equal(normalize(record, T + 1, timing), true);
    assert.equal(record.state, 'open');
  }
});

test('a half-open record with a live trial is left alone', () => {
  const record = halfOpen({ trial: trial({ conversation: 'c1' }) });
  assert.equal(normalize(record, T + 1, timing), false);
  assert.equal(record.state, 'half_open');
});

test('trip opens a new incident with a hold and no trial', () => {
  const record = closed({ failures: [{ at: T }], trial: trial() });
  trip(record, T, timing);
  assert.equal(record.state, 'open');
  assert.equal(record.opened_at, T);
  assert.equal(record.retry_at, T + timing.holdMs);
  assert.equal(record.trial, null);
  assert.deepEqual(record.failures, [{ at: T }], 'the evidence stays');
});

test('reopen keeps the incident start and the failures, and starts the hold again', () => {
  const record = halfOpen({ opened_at: 1, trial: trial(), failures: [{ at: T }] });
  reopen(record, T + 100, timing);
  assert.equal(record.state, 'open');
  assert.equal(record.opened_at, 1);
  assert.equal(record.retry_at, T + 100 + timing.holdMs);
  assert.equal(record.trial, null);
  assert.deepEqual(record.failures, [{ at: T }]);
});

test('close clears the incident, the trial and the failures', () => {
  const record = halfOpen({ trial: trial(), failures: [{ at: T }] });
  close(record);
  assert.deepEqual(record, closed());
});

test('a trial is claimed only when half-open, free and past the hold', () => {
  assert.equal(claimTrial(closed(), 'o', T, timing), false);
  assert.equal(claimTrial(open(), 'o', T, timing), false);
  assert.equal(claimTrial(halfOpen({ retry_at: T + 10 }), 'o', T, timing), false, 'the hold has not passed');
  assert.equal(claimTrial(halfOpen({ trial: trial() }), 'o', T, timing), false, 'one trial at a time');
  const record = halfOpen();
  assert.equal(claimTrial(record, 'o', T + timing.holdMs, timing), true);
  assert.deepEqual(record.trial, {
    owner: 'o',
    conversation: null,
    started: T + timing.holdMs,
    deadline: T + timing.holdMs + timing.trialMs,
  });
});

test('only the owner confirms a trial, once, before its deadline', () => {
  const record = halfOpen({ trial: trial() });
  assert.equal(confirmTrial(record, 'other', 'c1', T + 1), false);
  assert.equal(confirmTrial(record, 'o/r#1:ai:ready', 'c1', T + timing.trialMs), false, 'at the deadline');
  assert.equal(confirmTrial(record, 'o/r#1:ai:ready', 'c1', T + 1), true);
  assert.equal(record.trial?.conversation, 'c1');
  assert.equal(confirmTrial(record, 'o/r#1:ai:ready', 'c2', T + 2), false, 'already confirmed');
  assert.equal(confirmTrial(halfOpen(), 'o', 'c1', T), false, 'no trial');
});

test('abandoning a trial reopens for another hold; another owner cannot', () => {
  const record = halfOpen({ trial: trial({ conversation: 'c1' }) });
  assert.equal(abandonTrial(record, 'other', T + 1, timing), false);
  assert.equal(record.state, 'half_open');
  assert.equal(abandonTrial(record, 'o/r#1:ai:ready', T + 1, timing), true);
  assert.equal(record.state, 'open');
  assert.equal(record.retry_at, T + 1 + timing.holdMs);
  assert.equal(abandonTrial(open(), 'o', T, timing), false, 'no trial');
});

test('releasing a claim keeps the breaker half-open and only works for an unconfirmed claim of the owner', () => {
  const confirmed = halfOpen({ trial: trial({ conversation: 'c1' }) });
  assert.equal(releaseClaim(confirmed, 'o/r#1:ai:ready'), false);
  const record = halfOpen({ trial: trial() });
  assert.equal(releaseClaim(record, 'other'), false);
  assert.equal(releaseClaim(record, 'o/r#1:ai:ready'), true);
  assert.equal(record.state, 'half_open');
  assert.equal(record.trial, null);
  assert.equal(record.retry_at, T + timing.holdMs, 'no new hold');
});

test('a checkout from the trial conversation closes the breaker', () => {
  const record = halfOpen({ trial: trial({ conversation: 'c1' }), failures: [{ at: T }] });
  assert.equal(settleTrial(record, 'c1', 'checkout', T + 1, timing), true);
  assert.deepEqual(record, closed());
});

test('a failed or inconclusive trial reopens with a fresh hold', () => {
  for (const outcome of ['failed', 'inconclusive'] as const) {
    const record = halfOpen({ trial: trial({ conversation: 'c1' }) });
    assert.equal(settleTrial(record, 'c1', outcome, T + 1, timing), true);
    assert.equal(record.state, 'open');
    assert.equal(record.retry_at, T + 1 + timing.holdMs);
    assert.equal(record.trial, null);
  }
});

test('only the confirmed trial conversation settles: another one, an unconfirmed trial or no trial changes nothing', () => {
  const record = halfOpen({ trial: trial({ conversation: 'c1' }) });
  assert.equal(settleTrial(record, 'c2', 'checkout', T, timing), false);
  assert.equal(settleTrial(halfOpen({ trial: trial() }), 'c1', 'checkout', T, timing), false);
  assert.equal(settleTrial(halfOpen(), 'c1', 'checkout', T, timing), false);
  assert.equal(record.state, 'half_open');
});
