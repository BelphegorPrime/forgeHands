import type { JobStore } from '../store/jobs.ts';
import type { ProviderBreakerRecord, ProviderBreakerSnapshot, CloneBreakerState, Logger } from '../types.ts';

export const PROVIDER_BREAKER_WINDOW_MS = 10 * 60_000;
export const PROVIDER_BREAKER_HOLD_MS = 10 * 60_000;
export const PROVIDER_BREAKER_TRIAL_MS = 10 * 60_000;
export const PROVIDER_BREAKER_MIN_CONVERSATIONS = 3;

const SAFE_TIER = /^[^\u0000-\u001f]{1,200}$/;
const SAFE_CONVERSATION = /^[^\s\u0000-\u001f]{1,200}$/;
/** The job key (`repo#issue`) that claims a trial: no whitespace, no control characters, 1 to 300 chars. */
const SAFE_OWNER = /^[^\s\u0000-\u001f]{1,300}$/;
const emptyRecord = (): ProviderBreakerRecord => ({ state: 'closed', opened_at: null, retry_at: null, trial: null, failures: [] });

export class ProviderBreaker {
  private writes: Promise<void> = Promise.resolve();
  private jobs: JobStore;
  private now: () => number;
  private logger: Logger;
  private listeners = new Set<(from: CloneBreakerState, to: CloneBreakerState, tier: string) => void>();

  constructor(jobs: JobStore, now: () => number = Date.now, logger: Logger = console) {
    this.jobs = jobs; this.now = now; this.logger = logger;
  }

  snapshot(tier: string): ProviderBreakerSnapshot {
    const record = this.read(tier);
    this.normalize(record, this.now());
    return { state: record.state, since: record.opened_at, retry_at: record.retry_at, trial_until: record.trial?.deadline ?? null };
  }

  canStart(tier: string): boolean {
    const snapshot = this.snapshot(tier);
    return snapshot.state === 'closed' || (snapshot.state === 'half_open' && snapshot.trial_until === null);
  }

  onTransition(listener: (from: CloneBreakerState, to: CloneBreakerState, tier: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  advance(): Promise<void> {
    return this.enqueue(async () => {
      const records = this.jobs.meta.provider_breakers;
      if (!records) return;
      const now = this.now();
      const backups = new Map<string, ProviderBreakerRecord>();
      const transitions: [string, CloneBreakerState, CloneBreakerState][] = [];
      let changed = false;
      for (const tier of Object.keys(records)) {
        if (!this.validTier(tier)) continue;
        const before = structuredClone(records[tier]!);
        backups.set(tier, before);
        const record = records[tier]!;
        const from = record.state;
        changed = this.normalize(record, now) || changed;
        if (from !== record.state) transitions.push([tier, from, record.state]);
      }
      if (!changed) return;
      try { await this.jobs.persist(now); }
      catch (error) {
        for (const [tier, record] of backups) records[tier] = record;
        this.log(error);
        return;
      }
      this.emit(transitions);
    });
  }

  /** Claim the one half-open trial: `normal` when closed (start admitted), `held` when open or held by another, `trial` when this caller gets the reservation. */
  claim(tier: string, owner: string): Promise<'normal' | 'trial' | 'held'> {
    if (!this.validTier(tier) || !SAFE_OWNER.test(owner)) return Promise.resolve('held');
    return this.enqueue(async () => {
      const now = this.now();
      const records = this.jobs.meta.provider_breakers;
      const exists = !!records && Object.hasOwn(records, tier);
      const backup = exists ? structuredClone(records![tier]!) : null;
      const record = backup ? structuredClone(backup) : emptyRecord();
      const transitions: [string, CloneBreakerState, CloneBreakerState][] = [];
      const from = record.state;
      const changed = this.normalize(record, now);
      if (from !== record.state) transitions.push([tier, from, record.state]);

      if (record.state === 'closed') {
        // A closed breaker admits a start with no trial to claim: nothing claim-related to persist.
        if (changed) await this.commit(tier, record, backup, now, transitions);
        return 'normal';
      }
      if (record.state === 'open') {
        // The hold is still in force: no trial may be claimed.
        if (changed) await this.commit(tier, record, backup, now, transitions);
        return 'held';
      }
      // half_open
      const trial = record.trial;
      if (trial && trial.owner === owner && trial.conversation === null) {
        // The same owner resumes its unconfirmed claim after a restart.
        if (changed) await this.commit(tier, record, backup, now, transitions);
        return 'trial';
      }
      if (trial) {
        // A trial exists for another owner or is already confirmed: this start is held.
        if (changed) await this.commit(tier, record, backup, now, transitions);
        return 'held';
      }
      // No trial: claim one only when the hold has passed.
      if (record.retry_at !== null && now < record.retry_at) {
        if (changed) await this.commit(tier, record, backup, now, transitions);
        return 'held';
      }
      record.trial = { owner, conversation: null, started: now, deadline: now + PROVIDER_BREAKER_TRIAL_MS };
      const committed = await this.commit(tier, record, backup, now, transitions);
      return committed ? 'trial' : 'held';
    });
  }

  /** Bind the claimed trial to the conversation it created: only the owner may confirm, only while unconfirmed. */
  confirm(tier: string, owner: string, conversation: string): Promise<void> {
    if (!this.validTier(tier) || !SAFE_OWNER.test(owner) || !SAFE_CONVERSATION.test(conversation)) return Promise.resolve();
    return this.enqueue(async () => {
      const now = this.now();
      const records = this.jobs.meta.provider_breakers;
      const exists = !!records && Object.hasOwn(records, tier);
      const backup = exists ? structuredClone(records![tier]!) : null;
      const record = backup ? structuredClone(backup) : emptyRecord();
      const transitions: [string, CloneBreakerState, CloneBreakerState][] = [];
      const from = record.state;
      const changed = this.normalize(record, now);
      if (from !== record.state) transitions.push([tier, from, record.state]);

      if (record.state === 'half_open' && record.trial && record.trial.owner === owner && record.trial.conversation === null) {
        record.trial.conversation = conversation;
        await this.commit(tier, record, backup, now, transitions);
      } else if (changed) {
        await this.commit(tier, record, backup, now, transitions);
      }
    });
  }

  /** Release an unconfirmed claim without counting a failure: a confirmed trial is never abandoned by this call. */
  abandon(tier: string, owner: string): Promise<void> {
    if (!this.validTier(tier) || !SAFE_OWNER.test(owner)) return Promise.resolve();
    return this.enqueue(async () => {
      const now = this.now();
      const records = this.jobs.meta.provider_breakers;
      const exists = !!records && Object.hasOwn(records, tier);
      const backup = exists ? structuredClone(records![tier]!) : null;
      const record = backup ? structuredClone(backup) : emptyRecord();
      const transitions: [string, CloneBreakerState, CloneBreakerState][] = [];
      const from = record.state;
      const changed = this.normalize(record, now);
      if (from !== record.state) transitions.push([tier, from, record.state]);

      if (record.state === 'half_open' && record.trial && record.trial.owner === owner && record.trial.conversation === null) {
        record.trial = null;
        // state stays half_open, retry_at unchanged: no failure recorded, no transition emitted.
        await this.commit(tier, record, backup, now, transitions);
      } else if (changed) {
        await this.commit(tier, record, backup, now, transitions);
      }
    });
  }

  /** Only the confirmed trial conversation settles the trial: success closes and clears the window, failure reopens with a fresh hold. */
  settle(tier: string, conversation: string, successful: boolean): Promise<void> {
    if (!this.validTier(tier) || !SAFE_CONVERSATION.test(conversation)) return Promise.resolve();
    return this.enqueue(async () => {
      const now = this.now();
      const records = this.jobs.meta.provider_breakers;
      const exists = !!records && Object.hasOwn(records, tier);
      const backup = exists ? structuredClone(records![tier]!) : null;
      const record = backup ? structuredClone(backup) : emptyRecord();
      const transitions: [string, CloneBreakerState, CloneBreakerState][] = [];
      const from = record.state;
      const changed = this.normalize(record, now);
      if (from !== record.state) transitions.push([tier, from, record.state]);

      if (record.state === 'half_open' && record.trial && record.trial.conversation === conversation) {
        if (successful) {
          record.state = 'closed'; record.opened_at = null; record.retry_at = null; record.trial = null; record.failures = [];
          transitions.push([tier, 'half_open', 'closed']);
        } else {
          record.state = 'open'; record.trial = null; record.retry_at = now + PROVIDER_BREAKER_HOLD_MS;
          transitions.push([tier, 'half_open', 'open']);
        }
        await this.commit(tier, record, backup, now, transitions);
      } else if (changed) {
        await this.commit(tier, record, backup, now, transitions);
      }
    });
  }

  reportFailure(tier: string, conversation: string): Promise<boolean> {
    if (!this.validTier(tier) || typeof conversation !== 'string' || !SAFE_CONVERSATION.test(conversation)) return Promise.resolve(false);
    return this.enqueue(async () => {
      const now = this.now();
      const records = this.jobs.meta.provider_breakers;
      const exists = !!records && Object.hasOwn(records, tier);
      const backup = exists ? structuredClone(records![tier]!) : null;
      const record = backup ? structuredClone(backup) : emptyRecord();
      const transitions: [string, CloneBreakerState, CloneBreakerState][] = [];
      const from = record.state;
      const changed = this.normalize(record, now);
      if (from !== record.state) transitions.push([tier, from, record.state]);
      if (record.state === 'open') {
        // Open holds everything: no failure is recorded, nothing changes beyond normalize.
        return !changed || this.commit(tier, record, backup, now, transitions);
      }
      if (record.state === 'half_open') {
        // The admitted trial itself failed: reopen with a fresh hold.
        if (record.trial && record.trial.conversation === conversation) {
          record.state = 'open'; record.trial = null; record.retry_at = now + PROVIDER_BREAKER_HOLD_MS;
          transitions.push([tier, 'half_open', 'open']);
          return await this.commit(tier, record, backup, now, transitions);
        }
        // Any other conversation while half_open: older in-flight run or unconfirmed claim, no change.
        return !changed || this.commit(tier, record, backup, now, transitions);
      }
      // closed: count failures toward the threshold.
      if (record.failures.some((entry) => entry.conversation === conversation)) {
        if (changed) await this.commit(tier, record, backup, now, transitions);
        return false;
      }
      record.failures.push({ conversation, at: now });
      if (new Set(record.failures.map((entry) => entry.conversation)).size >= PROVIDER_BREAKER_MIN_CONVERSATIONS) {
        record.state = 'open'; record.opened_at = now; record.retry_at = now + PROVIDER_BREAKER_HOLD_MS; record.trial = null;
        transitions.push([tier, 'closed', 'open']);
      }
      const committed = await this.commit(tier, record, backup, now, transitions);
      return committed && record.state === 'open';
    });
  }

  private async commit(tier: string, record: ProviderBreakerRecord, backup: ProviderBreakerRecord | null, now: number, transitions: [string, CloneBreakerState, CloneBreakerState][]): Promise<boolean> {
    const records = this.jobs.meta.provider_breakers ?? (this.jobs.meta.provider_breakers = Object.create(null));
    if (!backup && !records[tier]) records[tier] = emptyRecord();
    records[tier] = record;
    try { await this.jobs.persist(now); }
    catch (error) {
      if (backup) records[tier] = backup;
      else delete records[tier];
      if (!Object.keys(records).length) delete this.jobs.meta.provider_breakers;
      this.log(error);
      return false;
    }
    this.emit(transitions);
    return true;
  }

  private normalize(record: ProviderBreakerRecord, now: number): boolean {
    let changed = false;
    if (record.state === 'half_open' && record.trial && record.trial.deadline <= now) {
      record.state = 'open'; record.trial = null; record.retry_at = now + PROVIDER_BREAKER_HOLD_MS; changed = true;
    } else if (record.state === 'open' && record.retry_at !== null && record.retry_at <= now) {
      record.state = 'half_open'; changed = true;
    }
    const failures = record.failures.filter((entry) => now - entry.at <= PROVIDER_BREAKER_WINDOW_MS);
    if (failures.length !== record.failures.length) { record.failures = failures; changed = true; }
    return changed;
  }

  private read(tier: string): ProviderBreakerRecord {
    if (!this.validTier(tier)) return emptyRecord();
    const record = this.jobs.meta.provider_breakers?.[tier];
    return record ? structuredClone(record) : emptyRecord();
  }

  private validTier(tier: string): boolean { return typeof tier === 'string' && SAFE_TIER.test(tier); }
  private emit(transitions: [string, CloneBreakerState, CloneBreakerState][]): void {
    for (const [tier, from, to] of transitions) for (const listener of this.listeners) {
      try { listener(from, to, tier); } catch (error) { this.log(error); }
    }
  }
  private log(error: unknown): void { this.logger.error('provider breaker: the ledger could not be written:', (error as Error)?.message); }
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writes.then(operation, operation);
    this.writes = result.then(() => {}, () => {});
    return result;
  }
}
