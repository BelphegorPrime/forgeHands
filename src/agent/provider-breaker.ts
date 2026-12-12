import type { JobStore } from '../store/jobs.ts';
import type { ProviderBreakerRecord, ProviderBreakerSnapshot, CloneBreakerState, Logger } from '../types.ts';

export const PROVIDER_BREAKER_WINDOW_MS = 10 * 60_000;
export const PROVIDER_BREAKER_HOLD_MS = 10 * 60_000;
export const PROVIDER_BREAKER_TRIAL_MS = 10 * 60_000;
export const PROVIDER_BREAKER_MIN_CONVERSATIONS = 3;

const SAFE_TIER = /^[^\u0000-\u001f]{1,200}$/;
const SAFE_CONVERSATION = /^[^\s\u0000-\u001f]{1,200}$/;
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
      this.normalize(record, now);
      if (from !== record.state) transitions.push([tier, from, record.state]);
      if (record.state === 'open' || record.state === 'half_open') {
        if (from !== record.state && await this.commit(tier, record, backup, now, transitions)) return true;
        return true;
      }
      if (record.failures.some((entry) => entry.conversation === conversation)) {
        if (from !== record.state) await this.commit(tier, record, backup, now, transitions);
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
