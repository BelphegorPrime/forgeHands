import { createHash } from 'node:crypto';
import { isExactDigest } from '../utils/redact.ts';
import { isRecord } from '../utils/records.ts';
import {
  AUDIT_GAP_KINDS,
  AUDIT_SCHEMA_VERSION,
  type AuditEvent,
  type AuditGap,
  type AuditGapKind,
  type AuditInput,
  type AuditSnapshot,
  decodeAuditEvent,
  projectAudit,
  reconcileAudit,
  retainAudit,
} from './audit.ts';

/** Safe in-process codes; the audit diagnostics never carry a payload or a raw error. */
export const AUDIT_DIAGNOSTIC_CODES = [
  'invalid_input',
  'duplicate_event',
  'invalid_gap',
  'write_failed',
  'load_corrupt',
  'load_unsupported',
] as const;
export type AuditDiagnosticCode = (typeof AUDIT_DIAGNOSTIC_CODES)[number];
export interface AuditDiagnostic {
  code: AuditDiagnosticCode;
}
export const AUDIT_DIAGNOSTIC_LIMIT = 100;
const AUDIT_CORRUPT_GAP_LIMIT = 100;
const AUDIT_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const AUDIT_REPOSITORY = /^[a-z0-9._-]{1,100}\/[a-z0-9._-]{1,100}$/;
const AUDIT_CORRELATION = /^[A-Za-z0-9][A-Za-z0-9._:/#@-]{0,199}$/;

function isAuditTime(value: unknown): value is string {
  if (typeof value !== 'string' || !AUDIT_UTC.test(value)) return false;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}

function isAuditInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Keep only the bounded fields of a gap, so a caller cannot stage arbitrary text or unknown keys. */
function decodeAuditGap(value: unknown): AuditGap | null {
  if (!isRecord(value)) return null;
  if (typeof value.kind !== 'string' || !(AUDIT_GAP_KINDS as readonly string[]).includes(value.kind)) return null;
  const gap: AuditGap = { kind: value.kind as AuditGapKind };
  if (value.sequence !== undefined) {
    if (!isAuditInteger(value.sequence)) return null;
    gap.sequence = value.sequence;
  }
  if (value.time !== undefined) {
    if (!isAuditTime(value.time)) return null;
    gap.time = value.time;
  }
  if (value.repository !== undefined) {
    if (typeof value.repository !== 'string' || !AUDIT_REPOSITORY.test(value.repository)) return null;
    gap.repository = value.repository;
  }
  if (value.issue !== undefined) {
    if (!isAuditInteger(value.issue)) return null;
    gap.issue = value.issue;
  }
  if (value.pullRequest !== undefined) {
    if (!isAuditInteger(value.pullRequest)) return null;
    gap.pullRequest = value.pullRequest;
  }
  if (value.correlationId !== undefined) {
    if (typeof value.correlationId !== 'string' || !AUDIT_CORRELATION.test(value.correlationId)) return null;
    gap.correlationId = value.correlationId;
  }
  return gap;
}

function newestChainHash(events: AuditEvent[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const hash = events[index].chainHash;
    if (hash !== undefined) return hash;
  }
  return undefined;
}

/** The link the first chained record points at, since no record precedes it. */
export const AUDIT_CHAIN_GENESIS = '0'.repeat(64);

// Keys are sorted at every depth, so the hash never depends on the order a row was built or parsed in.
function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== 'object') return value;
  const source = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) sorted[key] = sortKeys(source[key]);
  return sorted;
}

/** The link of one record: SHA-256 over its previous link and every field except its own `chainHash`. */
export function chainHashOf(event: AuditEvent): string {
  const body: Record<string, unknown> = { ...event };
  delete body.chainHash;
  return createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

export const AUDIT_PROBLEM_CODES = [
  'hash_mismatch',
  'link_broken',
  'unchained_after_chain',
  'sequence_out_of_order',
  'head_mismatch',
  'corrupt_record',
] as const;
export type AuditProblemCode = (typeof AUDIT_PROBLEM_CODES)[number];
export interface AuditProblem {
  code: AuditProblemCode;
  sequence?: number;
}
/** `verified`: every record is chained and links. `unverified`: no proof of breakage, but some history predates chaining or is incomplete. `broken`: a check failed. */
export type AuditVerdict = 'verified' | 'unverified' | 'broken';
export interface AuditVerification {
  verdict: AuditVerdict;
  chainedEvents: number;
  legacyEvents: number;
  problems: AuditProblem[];
}
export const AUDIT_VERIFICATION_PROBLEM_LIMIT = 100;
// Gaps that say some history is absent or unreadable; they keep a clean chain from counting as verified.
const UNVERIFIED_GAP_KINDS: readonly AuditGapKind[] = [
  'legacy',
  'corrupt_record',
  'unsupported_record',
  'missing_sequence',
];

/**
 * Check the chain of a snapshot without writing anything. An edit, a deletion, a reorder or a truncated tail is reported as
 * `broken`. The first retained chained record is only anchored, since the rows before it may have been rotated out, and a
 * complete rewrite of the file (with its head) only shows against a checkpoint kept outside the ledger (see audit-checkpoint.ts).
 */
export function verifyAuditChain(snapshot: AuditSnapshot): AuditVerification {
  const problems: AuditProblem[] = [];
  const note = (code: AuditProblemCode, sequence?: number): void => {
    if (problems.length >= AUDIT_VERIFICATION_PROBLEM_LIMIT) return;
    problems.push(sequence === undefined ? { code } : { code, sequence });
  };
  let legacyEvents = 0;
  let chainedEvents = 0;
  let previousSequence = 0;
  let last: AuditEvent | null = null;
  for (const event of snapshot.events) {
    if (event.sequence <= previousSequence) note('sequence_out_of_order', event.sequence);
    previousSequence = event.sequence;
    if (event.chainHash === undefined || event.chainPrevious === undefined) {
      // A record without a link after a linked one means the link was stripped, so it cannot count as legacy history.
      if (last !== null) note('unchained_after_chain', event.sequence);
      else legacyEvents += 1;
      continue;
    }
    if (chainHashOf(event) !== event.chainHash) note('hash_mismatch', event.sequence);
    if (last !== null && event.chainPrevious !== last.chainHash) note('link_broken', event.sequence);
    last = event;
    chainedEvents += 1;
  }
  if (snapshot.chainHead !== undefined && last !== null && last.chainHash !== snapshot.chainHead)
    note('head_mismatch', last.sequence);

  // A dropped row (a reorder, a duplicate or a malformed link) is removed evidence, so it is broken rather than merely unverified.
  for (const gap of snapshot.gaps) if (gap.kind === 'corrupt_record') note('corrupt_record', gap.sequence);
  const incomplete = snapshot.gaps.some((gap) => UNVERIFIED_GAP_KINDS.includes(gap.kind));
  const verdict: AuditVerdict =
    problems.length > 0 ? 'broken' : legacyEvents > 0 || incomplete ? 'unverified' : 'verified';
  return { verdict, chainedEvents, legacyEvents, problems };
}

/** What one write commits: the batch captured before its first I/O, and the snapshot the file will carry. */
export interface AuditBatch {
  events: AuditEvent[];
  gaps: AuditGap[];
  snapshot: AuditSnapshot;
}

/**
 * The audit timeline: committed records (what the last successful rename made durable) and the pending records a future write may commit.
 * It owns no file; the ledger file carries its snapshot, and JobStore writes it with the rest of the ledger.
 */
export class AuditLedger {
  // Committed audit state is what the last successful rename made durable; pending state is only what a future write may commit.
  private events: AuditEvent[] = [];
  private gaps: AuditGap[] = [];
  private retainedFromSequence = 1;
  private highWaterSequence = 0;
  private pendingEvents: AuditEvent[] = [];
  private pendingGaps: AuditGap[] = [];
  private diagnosticsLog: AuditDiagnostic[] = [];
  // The link of the newest committed chained record; the next batch continues from it.
  private chainHead: string | undefined;

  /**
   * Stage one validated audit record for the next write. A duplicate identity in committed or pending state is refused without
   * taking a sequence number, so the sequence stays dense and the caller can retry a genuinely new record.
   */
  recordAudit(input: AuditInput): AuditEvent | null {
    const sequence = this.highWaterSequence + this.pendingEvents.length + 1;
    const event = projectAudit(input, sequence);
    if (!event) {
      this.noteDiagnostic('invalid_input');
      return null;
    }
    if (
      this.events.some((committed) => committed.eventId === event.eventId) ||
      this.pendingEvents.some((pending) => pending.eventId === event.eventId)
    ) {
      this.noteDiagnostic('duplicate_event');
      return null;
    }
    this.pendingEvents.push(event);
    return structuredClone(event);
  }

  /** Stage a safe gap marker; unknown text, URLs and unrecognised kinds are refused as an in-process diagnostic only. */
  noteAuditGap(gap: AuditGap): void {
    const safe = decodeAuditGap(gap);
    if (!safe) {
      this.noteDiagnostic('invalid_gap');
      return;
    }
    this.pendingGaps.push(safe);
  }

  /** The committed snapshot only: pending records stay invisible until a rename has succeeded. */
  snapshot(): AuditSnapshot {
    const snapshot: AuditSnapshot = {
      events: structuredClone(this.events),
      gaps: structuredClone(this.gaps),
      retainedFromSequence: this.retainedFromSequence,
      highWaterSequence: this.highWaterSequence,
    };
    if (this.chainHead !== undefined) snapshot.chainHead = this.chainHead;
    return snapshot;
  }

  /** Policy-aborted dispatches must not reuse the intent identity if the same job starts after its dependency closes. */
  policyDeferredDispatches(repository: string): Set<string> {
    const ids = new Set<string>();
    const repo = repository.toLowerCase();
    for (const events of [this.events, this.pendingEvents]) {
      for (const event of events) {
        if (
          event.repository === repo &&
          event.type === 'dispatch' &&
          event.source === 'openhands' &&
          event.outcome === 'rejected' &&
          event.reasonCode === 'policy' &&
          event.attemptId
        )
          ids.add(event.attemptId);
      }
    }
    return ids;
  }

  /** Bounded, payload-free diagnostics from this process; never a substitute for the committed snapshot. */
  diagnostics(): AuditDiagnostic[] {
    return this.diagnosticsLog.map((diagnostic) => ({ ...diagnostic }));
  }

  private noteDiagnostic(code: AuditDiagnosticCode): void {
    this.diagnosticsLog.push({ code });
    if (this.diagnosticsLog.length > AUDIT_DIAGNOSTIC_LIMIT) this.diagnosticsLog.shift();
  }

  private refreshRetention(): void {
    this.retainedFromSequence = this.events.length > 0 ? this.events[0].sequence : this.highWaterSequence + 1;
  }

  // Malformed audit rows are dropped with a bounded safe marker; they must never stop valid jobs below from loading.
  load(raw: unknown, now: number): void {
    if (raw === undefined) {
      this.chainHead = undefined;
      this.gaps = [{ kind: 'legacy' }];
      this.refreshRetention();
      return;
    }
    if (!isRecord(raw)) {
      this.gaps = [{ kind: 'corrupt_record' }];
      this.noteDiagnostic('load_corrupt');
      this.refreshRetention();
      return;
    }
    const record = raw;

    const events: AuditEvent[] = [];
    const eventIds = new Set<string>();
    const sequences = new Set<number>();
    const gaps: AuditGap[] = [];
    let previousSequence = 0;
    let corruptGaps = 0;
    let highWater = 0;
    const corrupt = (sequence?: number): void => {
      if (corruptGaps >= AUDIT_CORRUPT_GAP_LIMIT) return;
      corruptGaps += 1;
      gaps.push(sequence === undefined ? { kind: 'corrupt_record' } : { kind: 'corrupt_record', sequence });
    };

    if (record.events !== undefined) {
      if (!Array.isArray(record.events)) {
        corrupt();
        this.noteDiagnostic('load_corrupt');
      } else {
        for (const row of record.events) {
          const event = decodeAuditEvent(row);
          if (!event) {
            const unsupported =
              isRecord(row) && typeof row.schemaVersion === 'number' && row.schemaVersion !== AUDIT_SCHEMA_VERSION;
            if (unsupported) {
              gaps.push({ kind: 'unsupported_record' });
              this.noteDiagnostic('load_unsupported');
            } else {
              corrupt();
              this.noteDiagnostic('load_corrupt');
            }
            continue;
          }
          // A duplicate identity or a row that moves backwards is corrupt evidence, so the first copy is kept and the sequence marked.
          if (eventIds.has(event.eventId) || sequences.has(event.sequence) || event.sequence <= previousSequence) {
            corrupt(event.sequence);
            this.noteDiagnostic('load_corrupt');
            continue;
          }
          eventIds.add(event.eventId);
          sequences.add(event.sequence);
          previousSequence = event.sequence;
          events.push(event);
          highWater = Math.max(highWater, event.sequence);
        }
      }
    }

    // A stored head that is not a digest is corrupt; without it the head is taken from the newest linked record that survived.
    let storedHead: string | undefined;
    if (record.chainHead !== undefined) {
      if (isExactDigest(record.chainHead)) storedHead = record.chainHead;
      else {
        corrupt();
        this.noteDiagnostic('load_corrupt');
      }
    }

    const storedHighWater = record.highWaterSequence;
    if (storedHighWater !== undefined) {
      if (typeof storedHighWater === 'number' && Number.isSafeInteger(storedHighWater) && storedHighWater >= 0) {
        highWater = Math.max(highWater, storedHighWater);
      } else {
        corrupt();
        this.noteDiagnostic('load_corrupt');
      }
    }

    if (record.gaps !== undefined) {
      if (!Array.isArray(record.gaps)) {
        corrupt();
        this.noteDiagnostic('load_corrupt');
      } else {
        for (const row of record.gaps) {
          const gap = decodeAuditGap(row);
          if (!gap) {
            corrupt();
            this.noteDiagnostic('load_corrupt');
            continue;
          }
          gaps.push(gap);
          if (gap.sequence !== undefined) highWater = Math.max(highWater, gap.sequence);
        }
      }
    }

    // Bound and reconcile what the file held before it becomes the in-memory committed state.
    const retained = retainAudit(
      reconcileAudit({
        events,
        gaps,
        retainedFromSequence: events.length > 0 ? events[0].sequence : highWater + 1,
        highWaterSequence: highWater,
      }),
      now,
    );
    this.events = retained.events;
    this.gaps = retained.gaps;
    this.highWaterSequence = retained.highWaterSequence;
    this.chainHead = storedHead ?? newestChainHash(retained.events);
    this.refreshRetention();
  }

  private forWrite(batchEvents: AuditEvent[], batchGaps: AuditGap[], now: number): AuditSnapshot {
    const events = [...this.events, ...batchEvents];
    const gaps = [...this.gaps, ...batchGaps];
    let highWater = this.highWaterSequence;
    for (const event of events) highWater = Math.max(highWater, event.sequence);
    for (const gap of gaps) if (gap.sequence !== undefined) highWater = Math.max(highWater, gap.sequence);
    return retainAudit(
      reconcileAudit({
        events,
        gaps,
        retainedFromSequence: events.length > 0 ? events[0].sequence : highWater + 1,
        highWaterSequence: highWater,
      }),
      now,
    );
  }

  /** The batch the next write commits, captured before its first I/O: a record staged during the rename belongs to the write after. */
  prepare(now: number): AuditBatch {
    // Each staged record is linked to the one before it, starting from the committed head, so the chain is built only from what will commit.
    const events: AuditEvent[] = [];
    let link = this.chainHead ?? AUDIT_CHAIN_GENESIS;
    for (const pending of this.pendingEvents) {
      const linked: AuditEvent = { ...pending, chainPrevious: link };
      link = chainHashOf(linked);
      events.push({ ...linked, chainHash: link });
    }
    const gaps = this.pendingGaps.slice();
    const snapshot = this.forWrite(events, gaps, now);
    if (events.length > 0) snapshot.chainHead = link;
    else if (this.chainHead !== undefined) snapshot.chainHead = this.chainHead;
    return { events, gaps, snapshot };
  }

  /** Publish a batch whose rename succeeded: the prepared arrays are committed now, and records staged meanwhile stay pending. */
  commit(batch: AuditBatch): void {
    this.events = batch.snapshot.events;
    this.gaps = batch.snapshot.gaps;
    this.pendingEvents.splice(0, batch.events.length);
    this.pendingGaps.splice(0, batch.gaps.length);
    this.highWaterSequence = batch.snapshot.highWaterSequence;
    this.chainHead = batch.snapshot.chainHead;
    this.refreshRetention();
  }

  /** A failed write stays retryable and leaves a gap marker, so the next successful write explains the history gap. */
  markWriteFailed(): void {
    this.noteDiagnostic('write_failed');
    if (!this.pendingGaps.some((gap) => gap.kind === 'write_failed')) this.pendingGaps.push({ kind: 'write_failed' });
  }
}
