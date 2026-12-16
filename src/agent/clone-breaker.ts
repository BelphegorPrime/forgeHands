// The clone breaker: one shared sandbox outage must not turn into a failure per ticket. Three confirmed clone failures in three distinct
// conversations across at least two repositories within ten minutes open it, and an open breaker holds every new start. After the hold one
// half-open trial may start; only positive checkout evidence from that trial closes the breaker again. Time alone never closes it.
//
// The durable record holds only the normalized failure class, the repository, the time and the conversation: never raw clone output, a clone
// URL, or a secret. It lives in the ledger (meta.clone_breaker), so a restart keeps the hold, the single-trial claim and the one notification.
import { type JobLedger, META_UNCHANGED } from '../store/job-store.ts';
import type {
  BreakerSnapshot,
  BreakerState,
  CloneBreakerRecord,
  CloneFailureClass,
  CloneFailureRecord,
  Logger,
} from '../types.ts';
import { CLONE_FAILURE_CLASSES } from '../types.ts';
import * as machine from './breaker-machine.ts';
import { SAFE_CONVERSATION, SAFE_OWNER } from './breaker-machine.ts';

/** The window in which confirmed failures count toward the threshold. */
export const CLONE_BREAKER_WINDOW_MS = 10 * 60_000;
/** How long an open breaker holds new starts before one half-open trial may be admitted. A failed trial reopens for the same time. */
export const CLONE_BREAKER_HOLD_MS = 10 * 60_000;
/** How long an admitted trial may take to show a checkout. Without that evidence it is inconclusive and the breaker reopens. */
export const CLONE_BREAKER_TRIAL_MS = 10 * 60_000;
export const CLONE_BREAKER_MIN_CONVERSATIONS = 3;
export const CLONE_BREAKER_MIN_REPOSITORIES = 2;

/** What a caller may report: the time is taken from the injected clock, never from the forge comment. */
export type CloneFailureReport = Omit<CloneFailureRecord, 'at'>;
/** The outcome of the half-open trial: only `checkout` closes the breaker; `failed` and `inconclusive` reopen it. */
export type CloneTrialOutcome = machine.TrialOutcome;

const SAFE_REPOSITORY = /^[^\s@/:]+(?:\/[^\s@/:]+)+$/;
const TIMING: machine.BreakerTiming = {
  windowMs: CLONE_BREAKER_WINDOW_MS,
  holdMs: CLONE_BREAKER_HOLD_MS,
  trialMs: CLONE_BREAKER_TRIAL_MS,
};

const emptyRecord = (): CloneBreakerRecord => ({
  state: 'closed',
  incident: 0,
  opened_at: null,
  retry_at: null,
  trial: null,
  notified: false,
  failures: [],
});

const validClass = (value: unknown): value is CloneFailureClass =>
  (CLONE_FAILURE_CLASSES as readonly string[]).includes(String(value));

export class CloneBreaker {
  jobs: JobLedger;
  now: () => number;
  logger: Logger;

  constructor(jobs: JobLedger, now: () => number = Date.now, logger: Logger = console) {
    this.jobs = jobs;
    this.now = now;
    this.logger = logger;
  }

  // Loaded from the ledger: a file without a breaker is closed, and a half-open claim that never got its conversation has no owner in this
  // process, so it reopens (inconclusive) instead of holding a start that does not exist. Call once after JobStore.load.
  async hydrate(): Promise<boolean> {
    const now = this.now();
    const { result } = await this.change(now, (record) => {
      const changed = this.normalize(record, now);
      const orphaned = record.state === 'half_open' && record.trial !== null && record.trial.conversation === null;
      if (orphaned) machine.reopen(record, now, TIMING);
      return { write: changed || orphaned, result: changed || orphaned };
    });
    return result;
  }

  // Every new start waits while the breaker is not closed: open holds all, half_open holds all but the claimed trial.
  holds(): boolean {
    return this.view(this.now()).state !== 'closed';
  }

  // Is one half-open trial free to be claimed now (the hold has passed and no trial is running)?
  trialReady(): boolean {
    const now = this.now();
    const record = this.view(now);
    return (
      record.state === 'half_open' && record.trial === null && (record.retry_at === null || now >= record.retry_at)
    );
  }

  /** Inspect the same timing transition without touching the live record or claiming the trial. */
  wouldBlock(now: number): boolean {
    const current = this.jobs.meta.clone_breaker;
    if (!current) return false;
    const projected = { ...current };
    this.normalize(projected, now);
    return (
      projected.state !== 'closed' &&
      !(
        projected.state === 'half_open' &&
        projected.trial === null &&
        (projected.retry_at === null || now >= projected.retry_at)
      )
    );
  }

  // Claim the one trial for a job before its start: the claim is written to the ledger first, so a restart sees who owns it. A claim
  // the ledger did not take is given back, so no start leaves on a reservation that a restart cannot see.
  async admitTrial(owner: string, now = this.now()): Promise<boolean> {
    if (!SAFE_OWNER.test(owner)) return false;
    const { ok, result } = await this.change(now, (record) => {
      this.normalize(record, now);
      const claimed = machine.claimTrial(record, owner, now, TIMING);
      return { write: claimed, result: claimed };
    });
    return ok && result;
  }

  // The claimed start produced its conversation: only that conversation may settle the trial from now on.
  async confirmTrial(owner: string, conversation: string, now = this.now()): Promise<boolean> {
    if (!SAFE_OWNER.test(owner) || !SAFE_CONVERSATION.test(conversation)) return false;
    const { result } = await this.change(now, (record) => {
      this.normalize(record, now);
      const confirmed = machine.confirmTrial(record, owner, conversation, now);
      return { write: confirmed, result: confirmed };
    });
    return result;
  }

  // The claimed start failed or its outcome is unknown: release the reservation and reopen for another hold. No second trial is left behind.
  async abandonTrial(owner: string, now = this.now()): Promise<boolean> {
    const { result } = await this.change(now, (record) => {
      this.normalize(record, now);
      const abandoned = machine.abandonTrial(record, owner, now, TIMING);
      return { write: abandoned, result: abandoned };
    });
    return result;
  }

  // Only the conversation of the admitted trial can settle it. Positive checkout evidence closes and clears the window; a failed or
  // inconclusive trial reopens for ten minutes in the same incident, so the notification is not sent again.
  async settleTrial(conversation: string, outcome: CloneTrialOutcome, now = this.now()): Promise<boolean> {
    const { result } = await this.change(now, (record) => {
      this.normalize(record, now);
      const settled = machine.settleTrial(record, conversation, outcome, now, TIMING);
      if (settled && outcome === 'checkout') record.notified = false;
      return { write: settled, result: settled };
    });
    return result;
  }

  // Record one confirmed failure. A replay of a conversation already in the window is ignored; old records expire, so the ledger keeps no
  // evidence longer than it can count. Returns whether the durable record changed.
  async reportFailure(report: CloneFailureReport, now = this.now()): Promise<boolean> {
    const failure = this.cleanReport(report);
    if (!failure) return false;
    const { result } = await this.change(now, (record) => {
      this.normalize(record, now);
      const before = JSON.stringify(record);
      if (record.failures.some((entry) => entry.conversation === failure.conversation))
        return { write: false, result: false };
      record.failures.push({ ...failure, at: now });
      if (record.state === 'closed') {
        const conversations = new Set(record.failures.map((entry) => entry.conversation));
        const repositories = new Set(record.failures.map((entry) => entry.repository));
        if (
          conversations.size >= CLONE_BREAKER_MIN_CONVERSATIONS &&
          repositories.size >= CLONE_BREAKER_MIN_REPOSITORIES
        ) {
          machine.trip(record, now, TIMING);
          record.incident += 1;
          record.notified = false;
        }
      } else if (record.trial?.conversation === failure.conversation) {
        // The admitted trial itself failed to clone: that is not positive evidence, so the hold starts again.
        machine.reopen(record, now, TIMING);
      }
      const changed = JSON.stringify(record) !== before;
      return { write: changed, result: changed };
    });
    return result;
  }

  // The incident's one notification: claimed durably before it is sent. A reopen keeps the claim; only a new incident claims again.
  // The claim counts only once the ledger holds it: on a failed write nothing is claimed, so a later call (after the ledger recovers)
  // can claim it, and a restart never finds an incident marked as told that was not.
  async claimNotification(now = this.now()): Promise<boolean> {
    const { ok, result } = await this.change(now, (record) => {
      this.normalize(record, now);
      if (record.state === 'closed' || record.notified) return { write: false, result: false };
      record.notified = true;
      return { write: true, result: true };
    });
    return ok && result;
  }

  // What the status views publish: state and timing only, never the evidence behind it.
  snapshot(): BreakerSnapshot {
    const record = this.view(this.now());
    return {
      state: record.state,
      since: record.state === 'closed' ? null : record.opened_at,
      retry_at: record.state === 'closed' ? null : record.retry_at,
      trial_until: record.trial?.deadline ?? null,
    };
  }

  state(): BreakerState {
    return this.view(this.now()).state;
  }

  // What the record says at `now`. A read moves an elapsed hold or trial on in memory (never written by itself), so a time-based change keeps
  // the moment it was first seen; the next write carries it into the ledger.
  private view(now: number): CloneBreakerRecord {
    const record = this.jobs.meta.clone_breaker ?? emptyRecord();
    this.normalize(record, now);
    return record;
  }

  // The shared lifecycle, plus this record's own field: the incident's notification claim only lives while the breaker is not closed.
  private normalize(record: CloneBreakerRecord, now: number): boolean {
    let changed = machine.normalize(record, now, TIMING);
    if (record.state === 'closed' && record.notified) {
      record.notified = false;
      changed = true;
    }
    return changed;
  }

  // One change to the durable record, made on the copy commitMeta hands over inside its queue, so two changes never start from the same old
  // record. `result` is what the change decided; `ok` is false when the ledger refused the write.
  private async change<T>(
    now: number,
    apply: (record: CloneBreakerRecord) => { write: boolean; result: T },
  ): Promise<{ ok: boolean; result: T }> {
    let result: T | undefined;
    try {
      await this.jobs.commitMeta(
        'clone_breaker',
        (draft) => {
          const record = draft ?? emptyRecord();
          const outcome = apply(record);
          result = outcome.result;
          return outcome.write ? record : META_UNCHANGED;
        },
        now,
      );
      return { ok: true, result: result as T };
    } catch (error) {
      this.logger.error('clone breaker: the ledger could not be written:', (error as Error)?.message);
      return { ok: false, result: result as T };
    }
  }

  // A report is trusted only in its normalized form: a repository full name and a conversation id, no URL, whitespace or control character.
  private cleanReport(report: CloneFailureReport): CloneFailureReport | null {
    if (!validClass(report?.class) || typeof report.repository !== 'string' || typeof report.conversation !== 'string')
      return null;
    const repository = report.repository.trim().toLowerCase();
    const conversation = report.conversation.trim();
    if (!SAFE_REPOSITORY.test(repository) || !SAFE_CONVERSATION.test(conversation)) return null;
    return { class: report.class, repository, conversation };
  }
}
