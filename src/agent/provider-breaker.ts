import { META_UNCHANGED, type JobLedger } from '../store/job-store.ts';
import type { BreakerSnapshot, BreakerState, Logger, ProviderBreakerRecord } from '../types.ts';
import * as machine from './breaker-machine.ts';
import { SAFE_CONVERSATION, SAFE_OWNER } from './breaker-machine.ts';

export const PROVIDER_BREAKER_WINDOW_MS = 10 * 60_000;
export const PROVIDER_BREAKER_HOLD_MS = 10 * 60_000;
export const PROVIDER_BREAKER_TRIAL_MS = 10 * 60_000;
export const PROVIDER_BREAKER_MIN_CONVERSATIONS = 3;

const TIMING: machine.BreakerTiming = {
  windowMs: PROVIDER_BREAKER_WINDOW_MS,
  holdMs: PROVIDER_BREAKER_HOLD_MS,
  trialMs: PROVIDER_BREAKER_TRIAL_MS,
};
const SAFE_TIER = /^[^\u0000-\u001f]{1,200}$/;
const emptyRecord = (): ProviderBreakerRecord => ({
  state: 'closed',
  opened_at: null,
  retry_at: null,
  trial: null,
  failures: [],
});

type Transition = [string, BreakerState, BreakerState];
/** What one change to a tier decided: whether the record is written, what the caller gets, and what it gets if the ledger refuses the write. */
interface Change<T> {
  write: boolean;
  result: T;
  onRefused?: T;
}

// One breaker per provider tier. The lifecycle is breaker-machine.ts; this class decides what a failure means (three conversations in
// the window), keeps a record per tier and tells listeners about transitions once the ledger holds them.
export class ProviderBreaker {
  private jobs: JobLedger;
  private now: () => number;
  private logger: Logger;
  private listeners = new Set<(from: BreakerState, to: BreakerState, tier: string) => void>();

  constructor(jobs: JobLedger, now: () => number = Date.now, logger: Logger = console) {
    this.jobs = jobs;
    this.now = now;
    this.logger = logger;
  }

  snapshot(tier: string): BreakerSnapshot {
    const record = this.read(tier);
    machine.normalize(record, this.now(), TIMING);
    return {
      state: record.state,
      since: record.opened_at,
      retry_at: record.retry_at,
      trial_until: record.trial?.deadline ?? null,
    };
  }

  /** Read committed recovery evidence without changing admission or touching the forge. */
  recoveryClosedAt(tier: string): number | null {
    const record = this.read(tier);
    const at = record.recovered_at;
    return record.state === 'closed' &&
      typeof at === 'number' &&
      Number.isSafeInteger(at) &&
      at >= 0 &&
      at <= this.now()
      ? at
      : null;
  }

  /** When the tier last had a provider failure (epoch ms), or null. Provider blocks wait for a quiet period after it. */
  lastFailureAt(tier: string): number | null {
    const at = this.read(tier).last_failure_at;
    return typeof at === 'number' && Number.isSafeInteger(at) && at >= 0 && at <= this.now() ? at : null;
  }

  canStart(tier: string): boolean {
    const snapshot = this.snapshot(tier);
    return snapshot.state === 'closed' || (snapshot.state === 'half_open' && snapshot.trial_until === null);
  }

  onTransition(listener: (from: BreakerState, to: BreakerState, tier: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Move every tier on in time (hold ended, trial expired). A tick with nothing to move on does not write the ledger. */
  async advance(): Promise<void> {
    const now = this.now();
    const transitions: Transition[] = [];
    try {
      const written = await this.jobs.commitMeta(
        'provider_breakers',
        (records) => {
          if (!records) return META_UNCHANGED;
          let changed = false;
          for (const tier of Object.keys(records)) {
            if (!this.validTier(tier)) continue;
            const record = records[tier]!;
            const from = record.state;
            changed = machine.normalize(record, now, TIMING) || changed;
            if (from !== record.state) transitions.push([tier, from, record.state]);
          }
          return changed ? records : META_UNCHANGED;
        },
        now,
      );
      if (written) this.emit(transitions);
    } catch (error) {
      this.log(error);
    }
  }

  /** Claim the one half-open trial: `normal` when closed (start admitted), `held` when open or held by another, `trial` when this caller gets the reservation. */
  claim(tier: string, owner: string): Promise<'normal' | 'trial' | 'held'> {
    if (!SAFE_OWNER.test(owner)) return Promise.resolve('held');
    if (!this.validTier(tier)) return Promise.resolve('normal');
    // A closed breaker admits every start and writes nothing, so it does not wait for the ledger queue.
    if (this.snapshot(tier).state === 'closed') return Promise.resolve('normal');
    return this.change<'normal' | 'trial' | 'held'>(tier, 'held', (record, now, transitions) => {
      const changed = this.normalize(tier, record, now, transitions);
      if (record.state === 'closed') {
        // A closed claim is only an admission check; pruning its projection would write on a no-op.
        return { write: false, result: 'normal' };
      }
      if (record.state === 'open') return { write: changed, result: 'held' };
      const trial = record.trial;
      // The same owner resumes its unconfirmed claim after a restart.
      if (trial && trial.owner === owner && trial.conversation === null) return { write: changed, result: 'trial' };
      // A trial exists for another owner or is already confirmed: this start is held.
      if (trial) return { write: changed, result: 'held' };
      if (!machine.claimTrial(record, owner, now, TIMING)) return { write: changed, result: 'held' };
      return { write: true, result: 'trial', onRefused: 'held' };
    });
  }

  /** Bind the claimed trial to the conversation it created: only the owner may confirm, only while unconfirmed. */
  confirm(tier: string, owner: string, conversation: string): Promise<void> {
    if (!this.validTier(tier) || !SAFE_OWNER.test(owner) || !SAFE_CONVERSATION.test(conversation))
      return Promise.resolve();
    return this.change<void>(tier, undefined, (record, now, transitions) => {
      this.normalize(tier, record, now, transitions);
      // The trial is only ever the owner's unconfirmed claim; machine.confirmTrial also refuses past the deadline, which normalize has handled.
      return { write: machine.confirmTrial(record, owner, conversation, now), result: undefined };
    });
  }

  /** Release an unconfirmed claim without counting a failure: a confirmed trial is never abandoned by this call. */
  abandon(tier: string, owner: string): Promise<void> {
    if (!this.validTier(tier) || !SAFE_OWNER.test(owner)) return Promise.resolve();
    return this.change<void>(tier, undefined, (record, now, transitions) => {
      this.normalize(tier, record, now, transitions);
      // The state stays half_open and retry_at unchanged: no failure recorded, no transition emitted.
      return { write: machine.releaseClaim(record, owner), result: undefined };
    });
  }

  /** Only the confirmed trial conversation settles the trial: success closes and clears the window, failure reopens with a fresh hold. */
  settle(tier: string, conversation: string, successful: boolean): Promise<void> {
    if (!this.validTier(tier) || !SAFE_CONVERSATION.test(conversation)) return Promise.resolve();
    return this.change<void>(tier, undefined, (record, now, transitions) => {
      this.normalize(tier, record, now, transitions);
      if (!machine.settleTrial(record, conversation, successful ? 'checkout' : 'failed', now, TIMING))
        return { write: false, result: undefined };
      if (successful) record.recovered_at = now;
      transitions.push([tier, 'half_open', successful ? 'closed' : 'open']);
      return { write: true, result: undefined };
    });
  }

  reportFailure(tier: string, conversation: string): Promise<boolean> {
    if (!this.validTier(tier) || typeof conversation !== 'string' || !SAFE_CONVERSATION.test(conversation))
      return Promise.resolve(false);
    return this.change<boolean>(tier, false, (record, now, transitions) => {
      const changed = this.normalize(tier, record, now, transitions);
      if (record.state === 'open') {
        // Open holds everything: no failure is recorded, nothing changes beyond normalize.
        return { write: changed, result: true, onRefused: false };
      }
      if (record.state === 'half_open') {
        // The admitted trial itself failed: reopen with a fresh hold. Any other conversation: an older in-flight run or an unconfirmed claim, no change.
        if (record.trial && record.trial.conversation === conversation) {
          machine.reopen(record, now, TIMING);
          record.last_failure_at = now;
          transitions.push([tier, 'half_open', 'open']);
          return { write: true, result: true, onRefused: false };
        }
        return { write: changed, result: true, onRefused: false };
      }
      // closed: count failures toward the threshold.
      if (record.failures.some((entry) => entry.conversation === conversation))
        return { write: changed, result: false };
      record.failures.push({ conversation, at: now });
      record.last_failure_at = now;
      if (new Set(record.failures.map((entry) => entry.conversation)).size >= PROVIDER_BREAKER_MIN_CONVERSATIONS) {
        machine.trip(record, now, TIMING);
        transitions.push([tier, 'closed', 'open']);
        return { write: true, result: true, onRefused: false };
      }
      return { write: true, result: false, onRefused: false };
    });
  }

  // The shared lifecycle; a state change it makes on its own (a hold that ended, a trial that expired) is a transition too.
  private normalize(tier: string, record: ProviderBreakerRecord, now: number, transitions: Transition[]): boolean {
    const from = record.state;
    const changed = machine.normalize(record, now, TIMING);
    if (from !== record.state) transitions.push([tier, from, record.state]);
    return changed;
  }

  // One change to one tier, made on the copy commitMeta hands over inside its queue, so two changes never start from the same old record.
  // Transitions are told to listeners only once the ledger holds the change; a refused write is logged and gives `refused` (or `onRefused`).
  private async change<T>(
    tier: string,
    refused: T,
    apply: (record: ProviderBreakerRecord, now: number, transitions: Transition[]) => Change<T>,
  ): Promise<T> {
    const now = this.now();
    const transitions: Transition[] = [];
    let outcome: Change<T> | undefined;
    try {
      const written = await this.jobs.commitMeta(
        'provider_breakers',
        (draft) => {
          const records = draft ?? Object.create(null);
          const record = Object.hasOwn(records, tier) ? records[tier] : emptyRecord();
          outcome = apply(record, now, transitions);
          if (!outcome.write) return META_UNCHANGED;
          records[tier] = record;
          return records;
        },
        now,
      );
      if (written) this.emit(transitions);
      return outcome!.result;
    } catch (error) {
      this.log(error);
      return outcome && 'onRefused' in outcome ? outcome.onRefused! : outcome ? outcome.result : refused;
    }
  }

  private read(tier: string): ProviderBreakerRecord {
    if (!this.validTier(tier)) return emptyRecord();
    const record = this.jobs.meta.provider_breakers?.[tier];
    return record ? structuredClone(record) : emptyRecord();
  }

  private validTier(tier: string): boolean {
    return typeof tier === 'string' && SAFE_TIER.test(tier);
  }
  private emit(transitions: Transition[]): void {
    for (const [tier, from, to] of transitions)
      for (const listener of this.listeners) {
        try {
          listener(from, to, tier);
        } catch (error) {
          this.log(error);
        }
      }
  }
  private log(error: unknown): void {
    this.logger.error('provider breaker: the ledger could not be written:', (error as Error)?.message);
  }
}
