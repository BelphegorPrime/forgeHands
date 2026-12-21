import {
  type DecisionContinuation,
  type DecisionRecord,
  type DecisionRequest,
  type DecisionResolution,
  type DecisionStatus,
  decisionContinuationKey,
  decodeDecisionRecord,
  decodeDecisionRequest,
} from '../types/decision.ts';
import type { Json } from '../types.ts';

export type DecisionResult =
  | { ok: true; record: DecisionRecord }
  | { ok: false; reason: 'invalid' | 'exists' | 'not_found' | 'stale_version'; current?: DecisionRecord };

export type DecisionPrepared =
  | { ok: true; record: DecisionRecord }
  | { ok: false; reason: 'invalid' | 'not_found' | 'stale_version'; current?: DecisionRecord };

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null;

/**
 * Decision records and their staged write. The records are part of the ledger file; the store passes in the write queue and the write, so
 * a decision commit shares the queue and the file with every other change.
 */
export class DecisionLedger {
  private records = new Map<string, DecisionRecord>();
  private staged: Map<string, DecisionRecord> | null = null;
  private readonly transact: <T>(run: () => T | Promise<T>) => Promise<T>;
  private readonly write: (now: number) => Promise<void>;

  constructor(transact: <T>(run: () => T | Promise<T>) => Promise<T>, write: (now: number) => Promise<void>) {
    this.transact = transact;
    this.write = write;
  }

  /** Reads one decision record from the ledger file; a record that is not valid or whose key differs is dropped with a note. */
  load(raw: unknown, drop: (collection: string, key: string) => void): void {
    if (!isObject(raw) || Array.isArray(raw)) return;
    for (const [key, value] of Object.entries(raw)) {
      const decoded = decodeDecisionRecord(value);
      if (decoded.ok && decoded.value.id === key) this.records.set(key, decoded.value);
      else drop('decisions', key);
    }
  }

  /** The section of the ledger file. Never forget a decision ID, even after expiry; it cannot reappear as pending. */
  save(): unknown {
    const records = this.staged ?? this.records;
    return records.size ? Object.fromEntries(records) : undefined;
  }

  get(id: string): DecisionRecord | null {
    const record = this.records.get(id);
    return record ? structuredClone(record) : null;
  }

  list(): DecisionRecord[] {
    return [...this.records.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((record) => structuredClone(record));
  }

  create(request: DecisionRequest, now = Date.now()): Promise<DecisionResult> {
    return this.transact(async () => {
      const decoded = decodeDecisionRequest(request);
      if (!decoded.ok) return { ok: false, reason: 'invalid' };
      const parsed = decoded.value;
      const current = this.get(parsed.id);
      if (current) return { ok: false, reason: 'exists', current };
      return this.commit(
        {
          ...parsed,
          version: 1,
          status: 'pending',
          continuation: { key: decisionContinuationKey(parsed.id), state: 'none' },
        },
        now,
      );
    });
  }

  update(
    id: string,
    expectedVersion: number,
    update: { status?: DecisionStatus; resolution?: DecisionResolution; continuation?: Partial<DecisionContinuation> },
    now = Date.now(),
  ): Promise<DecisionResult> {
    return this.transact(async () => {
      const prepared = this.prepare(id, expectedVersion, update);
      return prepared.ok ? this.commit(prepared.record, now) : prepared;
    });
  }

  /**
   * The record an update would write, checked against the committed one, with nothing written. Call it inside the write queue; a caller
   * that also changes other sections of the ledger commits the record with commit() in the same write.
   */
  prepare(
    id: string,
    expectedVersion: number,
    update: { status?: DecisionStatus; resolution?: DecisionResolution; continuation?: Partial<DecisionContinuation> },
  ): DecisionPrepared {
    const current = this.records.get(id);
    if (!current) return { ok: false, reason: 'not_found' };
    if (current.version !== expectedVersion)
      return { ok: false, reason: 'stale_version', current: structuredClone(current) };
    const status = update.status === undefined ? current.status : update.status;
    if (current.status !== 'pending' && current.status !== 'deferred' && status !== current.status)
      return { ok: false, reason: 'invalid' };
    const record = decodeDecisionRecord({
      ...current,
      version: current.version + 1,
      status,
      resolution: update.resolution === undefined ? current.resolution : update.resolution,
      continuation: { ...current.continuation, ...update.continuation, key: decisionContinuationKey(id) },
    });
    return record.ok ? { ok: true, record: record.value } : { ok: false, reason: 'invalid' };
  }

  /**
   * Writes one prepared record with the whole ledger file and publishes it only when the rename succeeded. The caller holds the write queue
   * and has already changed any other section it commits in this write; a failed write throws and leaves the committed records as they were.
   */
  async commit(record: DecisionRecord, now: number): Promise<{ ok: true; record: DecisionRecord }> {
    const next = new Map(this.records);
    next.set(record.id, record);
    this.staged = next;
    try {
      await this.write(now);
    } finally {
      this.staged = null;
    }
    this.records = next;
    return { ok: true, record: structuredClone(record) };
  }
}
