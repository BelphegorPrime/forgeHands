// The closed / open / half-open lifecycle shared by the clone breaker and the provider breaker, as pure functions over a record and a time.
// No I/O and no ledger: each breaker keeps its own policy (what counts as a trip, how a key is handled, what else its record holds) and
// writes the record it gets back through JobStore.commitMeta.
import type { BreakerState, BreakerTrial } from '../types.ts';

/** The part of a durable breaker record this machine moves. A breaker's record may carry more; the machine leaves that alone. */
export interface BreakerCore {
  state: BreakerState;
  opened_at: number | null;
  /** When the hold ends and one half-open trial may be admitted. */
  retry_at: number | null;
  trial: BreakerTrial | null;
  /** Failure evidence; only the time matters here. */
  failures: { at: number }[];
}

/** The three durations of a breaker. */
export interface BreakerTiming {
  /** How long a failure counts toward the threshold. */
  windowMs: number;
  /** How long an open breaker holds new starts, and how long a reopened one holds again. */
  holdMs: number;
  /** How long an admitted trial may take to show positive evidence. */
  trialMs: number;
}

/** The outcome of a trial: only `checkout` closes the breaker; `failed` and `inconclusive` reopen it. */
export type TrialOutcome = 'checkout' | 'failed' | 'inconclusive';

/** The job key (`repo#issue`) that claims a trial: no whitespace, no control characters, 1 to 300 chars. */
export const SAFE_OWNER = /^[^\s\u0000-\u001f]{1,300}$/;
export const SAFE_CONVERSATION = /^[^\s\u0000-\u001f]{1,200}$/;

/**
 * Drops what can no longer count or hold, and moves an elapsed hold to half_open. A trial past its deadline, or one that cannot be
 * trusted, is inconclusive and reopens. It never closes the breaker: only positive evidence does. Returns whether the record changed.
 */
export function normalize(record: BreakerCore, now: number, timing: BreakerTiming): boolean {
  let changed = false;
  const failures = record.failures.filter(
    (entry) => Number.isFinite(entry.at) && entry.at <= now && now - entry.at <= timing.windowMs,
  );
  if (failures.length !== record.failures.length) {
    record.failures = failures;
    changed = true;
  }
  if (record.state === 'closed') {
    // A closed breaker keeps the failures still counting toward its threshold; only stale incident fields go.
    if (record.opened_at !== null || record.retry_at !== null || record.trial !== null) {
      record.opened_at = null;
      record.retry_at = null;
      record.trial = null;
      changed = true;
    }
    return changed;
  }
  if (record.opened_at === null) {
    record.opened_at = now;
    changed = true;
  }
  if (record.state === 'open') {
    if (record.trial !== null) {
      record.trial = null;
      changed = true;
    }
    if (record.retry_at === null) {
      record.retry_at = record.opened_at + timing.holdMs;
      changed = true;
    }
    if (now >= record.retry_at) {
      record.state = 'half_open';
      changed = true;
    }
    return changed;
  }
  // half_open: an expired or incomplete trial is inconclusive and reopens; a trial never holds forever.
  const trial = record.trial;
  if (
    trial &&
    (trial.deadline <= now ||
      trial.started > now ||
      trial.deadline > trial.started + timing.trialMs ||
      !SAFE_OWNER.test(trial.owner) ||
      (trial.conversation !== null && !SAFE_CONVERSATION.test(trial.conversation)))
  ) {
    reopen(record, now, timing);
    changed = true;
  }
  return changed;
}

/** A new incident: open, with a fresh hold and no trial. */
export function trip(record: BreakerCore, now: number, timing: BreakerTiming): void {
  record.state = 'open';
  record.opened_at = now;
  record.retry_at = now + timing.holdMs;
  record.trial = null;
}

/** A failed or inconclusive trial is the same incident: the failure window stays, the hold starts again. */
export function reopen(record: BreakerCore, now: number, timing: BreakerTiming): void {
  record.state = 'open';
  record.trial = null;
  record.opened_at ??= now;
  record.retry_at = now + timing.holdMs;
}

/** Positive evidence: closed, with no incident and no failure left. */
export function close(record: BreakerCore): void {
  record.state = 'closed';
  record.opened_at = null;
  record.retry_at = null;
  record.trial = null;
  record.failures = [];
}

/** Claim the one half-open trial. False unless the breaker is half-open, no trial runs and the hold has passed. */
export function claimTrial(record: BreakerCore, owner: string, now: number, timing: BreakerTiming): boolean {
  if (record.state !== 'half_open' || record.trial !== null) return false;
  if (record.retry_at !== null && now < record.retry_at) return false;
  record.trial = { owner, conversation: null, started: now, deadline: now + timing.trialMs };
  return true;
}

/** The claimed start produced its conversation: only that conversation may settle the trial from now on. */
export function confirmTrial(record: BreakerCore, owner: string, conversation: string, now: number): boolean {
  const trial = record.trial;
  if (!trial || trial.owner !== owner || trial.conversation !== null || now >= trial.deadline) return false;
  trial.conversation = conversation;
  return true;
}

/** The claimed start failed or its outcome is unknown: the trial goes and the breaker reopens for another hold. */
export function abandonTrial(record: BreakerCore, owner: string, now: number, timing: BreakerTiming): boolean {
  if (!record.trial || record.trial.owner !== owner) return false;
  reopen(record, now, timing);
  return true;
}

/** Give back a claim that never got its conversation, without a failure and without a new hold: the breaker stays half-open. */
export function releaseClaim(record: BreakerCore, owner: string): boolean {
  const trial = record.trial;
  if (record.state !== 'half_open' || !trial || trial.owner !== owner || trial.conversation !== null) return false;
  record.trial = null;
  return true;
}

/** Only the conversation of the confirmed trial settles it: `checkout` closes, anything else reopens. */
export function settleTrial(
  record: BreakerCore,
  conversation: string,
  outcome: TrialOutcome,
  now: number,
  timing: BreakerTiming,
): boolean {
  const trial = record.trial;
  if (record.state !== 'half_open' || !trial || trial.conversation === null || trial.conversation !== conversation)
    return false;
  if (outcome === 'checkout') close(record);
  else reopen(record, now, timing);
  return true;
}
