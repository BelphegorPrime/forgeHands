import { randomUUID } from 'node:crypto';
import type { StateFiles } from '../runtime/files.ts';
import {
  decodeLimitRecord,
  decodeRuntimeLimitRecord,
  type LimitRecord,
  type RuntimeLimitRecord,
} from '../agent/control-limits.ts';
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
import type {
  AttemptRecord,
  BreakerState,
  CloneBreakerRecord,
  ControlAction,
  ControlRecord,
  E2eInterruptedRecord,
  E2eLedger,
  E2eRecord,
  E2eRunningRecord,
  EpicGapRecord,
  EpicSweepRecord,
  FiledFinding,
  FindingRecord,
  Hold,
  InfraRetryRecord,
  Job,
  JobStatus,
  Json,
  Logger,
  MergeRecord,
  NewJob,
  OperatorRecord,
  ProviderBreakerRecord,
  ReleaseAuthorization,
  RerunRecord,
  RevertRecord,
  ReviewRoundRecord,
  ScopeRequestRecord,
  StalledRecord,
  StuckRecord,
} from '../types.ts';
import {
  CLONE_FAILURE_CLASSES,
  REVIEW_ESCALATION_TEXT_LIMIT,
  REVIEW_FINDING_KEY_LIMIT,
  REVIEW_FINDING_LIMIT,
  REVIEW_HISTORY_LIMIT,
} from '../types.ts';
import { type DecodeResult, type Decoder, decodeIssue } from '../utils/decoder.ts';
import { issueOfKey, prKey, repositoryOfKey, ticketKey } from '../utils/keys.ts';
import { decodeAttempt, sanitizeAttempt } from './attempts.ts';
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
import { decodeRiskRecord, sanitizeRiskRecord } from './risk-records.ts';

const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const ATTEMPTS_MAX = 10_000;
export const RISK_RECORD_LIMIT = 500;
export const RISK_RECORD_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
// `waiting`: the issue depends on issues that are still open; it starts when the last one closes.
export const ACTIVE = new Set<JobStatus>(['waiting', 'queued', 'running']);

interface SeenLabels {
  labels: string[];
  seen: number;
}
export interface RiskRecord {
  repository: string;
  pullRequest: number;
  head: string;
  mergeBase: string | null;
  assessedAt: number;
  policyRevision: string;
  mode: 'advisory' | 'enforced';
  severity: 'low' | 'elevated' | 'high' | 'unknown';
  matchedRuleIds: string[];
  gates: { requiredChecks: string[]; migrationProofChecks: string[]; securityReview: boolean; human: boolean };
  missingEvidence: string[];
}
type AttemptPatch = Partial<
  Pick<
    AttemptRecord,
    | 'finishedAt'
    | 'terminalReason'
    | 'infrastructureKind'
    | 'requestedModel'
    | 'actualModel'
    | 'actualProvider'
    | 'tokens'
    | 'costAmount'
    | 'costCurrency'
    | 'reviewVerdict'
  >
>;

function exhaustionSplitKey(repository: string, number: number): string | undefined {
  if (/\s/.test(repository) || repository.includes('#')) return undefined;
  const parts = repository.split('/');
  if (parts.length !== 2) return undefined;
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return undefined;
  if (!Number.isSafeInteger(number) || number < 1) return undefined;
  return ticketKey(repository, number);
}

export function completedE2eRecord(meta: E2eLedger | undefined): E2eRecord | undefined {
  if (!meta) return undefined;
  if (typeof meta.version !== 'string') return undefined;
  if (typeof meta.finished !== 'number') return undefined;
  if (!Array.isArray(meta.results)) return undefined;
  const { running, interrupted, ...completed } = meta;
  return completed as E2eRecord;
}

// Persistent issue ledger: one record per started or queued run (repo#issue:label -> conversation).
export type DecisionResult =
  | { ok: true; record: DecisionRecord }
  | { ok: false; reason: 'invalid' | 'exists' | 'not_found' | 'stale_version'; current?: DecisionRecord };

/** Returned by a `commitMeta` mutation that changed nothing: no value is assigned and the ledger is not written. */
export const META_UNCHANGED: unique symbol = Symbol('meta unchanged');

export type LedgerMeta = {
  digest_sent?: string;
  /** When the last reminder pass ran (ms); a restart after its time runs it once. */
  reminder_sent?: number;
  e2e?: E2eLedger;
  clone_breaker?: CloneBreakerRecord;
  provider_breakers?: Record<string, ProviderBreakerRecord>;
  control?: Record<string, ControlRecord>;
  idle_alert?: { since: number | null; alerted: boolean };
  control_limits?: RuntimeLimitRecord;
  limit_override?: LimitRecord;
};

// A copy a commit may change freely. A record keyed by a name taken from outside stays prototype-less, so a name such as `__proto__` stays plain data.
function cloneMeta<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== null)
    return structuredClone(value);
  const copy = Object.create(null);
  for (const [name, entry] of Object.entries(value))
    Object.defineProperty(copy, name, {
      value: structuredClone(entry),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  return copy;
}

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
  if (!isObject(value) || Array.isArray(value)) return null;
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

export class JobStore {
  private decisions = new Map<string, DecisionRecord>();
  private staged: Map<string, DecisionRecord> | null = null;
  // Committed audit state is what the last successful rename made durable; pending state is only what a future write may commit.
  private auditEvents: AuditEvent[] = [];
  private auditGaps: AuditGap[] = [];
  private auditRetainedFromSequence = 1;
  private auditHighWaterSequence = 0;
  private pendingAuditEvents: AuditEvent[] = [];
  private pendingAuditGaps: AuditGap[] = [];
  private auditDiagnosticsLog: AuditDiagnostic[] = [];

  private static readonly DECISIONS: Collection = {
    file: 'decisions',
    load(store, raw, drop) {
      if (!isObject(raw) || Array.isArray(raw)) return;
      for (const [key, value] of Object.entries(raw)) {
        const decoded = decodeDecisionRecord(value);
        if (decoded.ok && decoded.value.id === key) store.decisions.set(key, decoded.value);
        else drop('decisions', key);
      }
    },
    // Never forget a decision ID, even after expiry; it cannot reappear as pending.
    prune() {},
    save(store) {
      const decisions = store.staged ?? store.decisions;
      return decisions.size ? Object.fromEntries(decisions) : undefined;
    },
  };

  file: string;
  jobs = new Map<string, Job>();
  labels = new Map<string, SeenLabels>(); // repo#issue -> { labels, seen }: the labels seen on the last event of an issue
  exhaustionSplits = new Map<string, true>();
  prioritySetters = new Map<string, Record<string, string>>();
  /** Small facts that must outlive a restart and belong to no job: the date of the last digest (`digest_sent`, YYYY-MM-DD in TZ),
   * the end-to-end record (`e2e`) and the clone breaker (`clone_breaker`, see agent/clone-breaker.ts). */
  ledgerMeta: LedgerMeta = {};
  /** Readers only: assigning a key does not compile (nested values are not frozen). Change a fact with `commitMeta`, which persists it and rolls it back on a failed write. */
  get meta(): Readonly<LedgerMeta> {
    return this.ledgerMeta;
  }
  /** Keys of things already done, kept 30 days: a human comment that restarted a run (`comment:<repo>#<n>#<id>`), a notice sent once (`limit:<repo>#<n>:<label>`). */
  dedupe = new Map<string, number>();
  /** Two-key merges on hold (TWO_KEYS_HOLD_MINUTES), per pull request ("repo#pr<n>"). Held until merged, cleared or the pull request changes; never pruned by age. */
  holds = new Map<string, Hold>();
  reviewRounds = new Map<string, ReviewRoundRecord>();
  /** Validated scope hand-backs (lowercase repo#issue), retained independently of the job history. */
  scopeRequests = new Map<string, ScopeRequestRecord>();
  /** Latest explanatory snapshot per PR, keyed by prKey(repository, number). */
  riskRecords = new Map<string, RiskRecord>();
  orphanHeads = new Map<string, string>();
  /** Blocked agent pull requests ("repo#pr<n>"), see StuckRecord and stuck.ts. Kept until the pull request is closed or unblocked. */
  stuck = new Map<string, StuckRecord>();
  /** Infrastructure CI retry records, keyed by "repository@sha" and kept 30 days. */
  infraRetries = new Map<string, InfraRetryRecord>();
  /** Epics the epic review found still open ("repo#n"), see EpicGapRecord and epic-gaps.ts. Kept until the epic is found closed. */
  epicGaps = new Map<string, EpicGapRecord>();
  /** Epics the epic sweep looked at while they are open ("repo#n"), see EpicSweepRecord and epic-sweep.ts. Dropped when the epic is found closed. */
  epicSweeps = new Map<string, EpicSweepRecord>();
  /** Tickets the ticket watchdog found stalled ("repo#n"), see StalledRecord and review-sweep.ts. Kept until the ticket is closed, or the human took its label off. */
  stalled = new Map<string, StalledRecord>();
  /** Tickets labelled OPERATOR_LABEL that ForgeHands has seen ("repo#n", lower case), kept until the ticket is closed (see OperatorRecord). */
  operatorTickets = new Map<string, OperatorRecord>();
  /** What ForgeHands merged, kept 30 days (see Merger.recordMerge): the daily limit and REVERT_ON_RED read it. */
  merges: MergeRecord[] = [];
  /** Reverts of merges that turned the default branch red (REVERT_RETRIES), kept 30 days. */
  reverts: RevertRecord[] = [];
  /** Reruns of a failed run that was green before its merge (RERUN_TIMEOUT_MINUTES), kept 30 days: one per commit. */
  reruns: RerunRecord[] = [];
  /** NOT OK points with a normalized reason, kept 30 days (RECURRING_REASON_MIN counts the last 14 of them, see recurring.ts). */
  findings: FindingRecord[] = [];
  /** One record per run attempt (see AttemptRecord and store/attempts.ts), kept 30 days and at most 10,000. */
  attempts: AttemptRecord[] = [];
  /** The ticket filed for a recurring reason, per "repo|reason". Kept: a reason has one ticket while it is open. */
  filedFindings = new Map<string, FiledFinding>();
  /** Issues ("repo#n", lower case) the forge answered 404 for on two passes of the ledger sync, with the time they were marked (see LedgerSync). */
  deletedInForge = new Map<string, number>();
  /** Passes of the ledger sync that found an issue missing (404, confirmed by ticketGone), by "repo#n" (lower case). Reset by a read that finds it. */
  goneChecks = new Map<string, number>();
  writes: Promise<void> = Promise.resolve();

  logger: Logger;

  private readonly files: StateFiles;

  constructor(file: string, logger: Logger, files: StateFiles) {
    this.files = files;
    this.file = file;
    this.logger = logger;
  }

  /**
   * Stage one validated audit record for the next write. A duplicate identity in committed or pending state is refused without
   * taking a sequence number, so the sequence stays dense and the caller can retry a genuinely new record.
   */
  recordAudit(input: AuditInput): AuditEvent | null {
    const sequence = this.auditHighWaterSequence + this.pendingAuditEvents.length + 1;
    const event = projectAudit(input, sequence);
    if (!event) {
      this.noteAuditDiagnostic('invalid_input');
      return null;
    }
    if (
      this.auditEvents.some((committed) => committed.eventId === event.eventId) ||
      this.pendingAuditEvents.some((pending) => pending.eventId === event.eventId)
    ) {
      this.noteAuditDiagnostic('duplicate_event');
      return null;
    }
    this.pendingAuditEvents.push(event);
    return structuredClone(event);
  }

  /** Stage a safe gap marker; unknown text, URLs and unrecognised kinds are refused as an in-process diagnostic only. */
  noteAuditGap(gap: AuditGap): void {
    const safe = decodeAuditGap(gap);
    if (!safe) {
      this.noteAuditDiagnostic('invalid_gap');
      return;
    }
    this.pendingAuditGaps.push(safe);
  }

  /** The committed snapshot only: pending records stay invisible until a rename has succeeded. */
  auditSnapshot(): AuditSnapshot {
    return {
      events: structuredClone(this.auditEvents),
      gaps: structuredClone(this.auditGaps),
      retainedFromSequence: this.auditRetainedFromSequence,
      highWaterSequence: this.auditHighWaterSequence,
    };
  }

  /** Policy-aborted dispatches must not reuse the intent identity if the same job starts after its dependency closes. */
  policyDeferredDispatches(repository: string): Set<string> {
    const ids = new Set<string>();
    const repo = repository.toLowerCase();
    for (const events of [this.auditEvents, this.pendingAuditEvents]) {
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
  auditDiagnostics(): AuditDiagnostic[] {
    return this.auditDiagnosticsLog.map((diagnostic) => ({ ...diagnostic }));
  }

  private noteAuditDiagnostic(code: AuditDiagnosticCode): void {
    this.auditDiagnosticsLog.push({ code });
    if (this.auditDiagnosticsLog.length > AUDIT_DIAGNOSTIC_LIMIT) this.auditDiagnosticsLog.shift();
  }

  private refreshAuditRetention(): void {
    this.auditRetainedFromSequence =
      this.auditEvents.length > 0 ? this.auditEvents[0].sequence : this.auditHighWaterSequence + 1;
  }

  // Malformed audit rows are dropped with a bounded safe marker; they must never stop valid jobs below from loading.
  private loadAudit(raw: unknown, now: number): void {
    if (raw === undefined) {
      this.auditGaps = [{ kind: 'legacy' }];
      this.refreshAuditRetention();
      return;
    }
    if (!isObject(raw) || Array.isArray(raw)) {
      this.auditGaps = [{ kind: 'corrupt_record' }];
      this.noteAuditDiagnostic('load_corrupt');
      this.refreshAuditRetention();
      return;
    }
    const record = raw as Record<string, unknown>;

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
        this.noteAuditDiagnostic('load_corrupt');
      } else {
        for (const row of record.events) {
          const event = decodeAuditEvent(row);
          if (!event) {
            const unsupported =
              isObject(row) && typeof row.schemaVersion === 'number' && row.schemaVersion !== AUDIT_SCHEMA_VERSION;
            if (unsupported) {
              gaps.push({ kind: 'unsupported_record' });
              this.noteAuditDiagnostic('load_unsupported');
            } else {
              corrupt();
              this.noteAuditDiagnostic('load_corrupt');
            }
            continue;
          }
          // A duplicate identity or a row that moves backwards is corrupt evidence, so the first copy is kept and the sequence marked.
          if (eventIds.has(event.eventId) || sequences.has(event.sequence) || event.sequence <= previousSequence) {
            corrupt(event.sequence);
            this.noteAuditDiagnostic('load_corrupt');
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

    const storedHighWater = record.highWaterSequence;
    if (storedHighWater !== undefined) {
      if (typeof storedHighWater === 'number' && Number.isSafeInteger(storedHighWater) && storedHighWater >= 0) {
        highWater = Math.max(highWater, storedHighWater);
      } else {
        corrupt();
        this.noteAuditDiagnostic('load_corrupt');
      }
    }

    if (record.gaps !== undefined) {
      if (!Array.isArray(record.gaps)) {
        corrupt();
        this.noteAuditDiagnostic('load_corrupt');
      } else {
        for (const row of record.gaps) {
          const gap = decodeAuditGap(row);
          if (!gap) {
            corrupt();
            this.noteAuditDiagnostic('load_corrupt');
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
    this.auditEvents = retained.events;
    this.auditGaps = retained.gaps;
    this.auditHighWaterSequence = retained.highWaterSequence;
    this.refreshAuditRetention();
  }

  private auditForWrite(batchEvents: AuditEvent[], batchGaps: AuditGap[], now: number): AuditSnapshot {
    const events = [...this.auditEvents, ...batchEvents];
    const gaps = [...this.auditGaps, ...batchGaps];
    let highWater = this.auditHighWaterSequence;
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

  setRiskRecord(record: RiskRecord): void {
    let sanitized: RiskRecord | null = null;
    try {
      if (record && !Array.isArray(record) && typeof record.repository === 'string') {
        const decoded = decodeRiskRecord({ ...record, repository: record.repository.toLowerCase() });
        if (decoded.ok) sanitized = decoded.value;
      }
    } catch {
      // Ignore malformed inputs even when reading or copying them throws.
    }
    if (!sanitized) {
      this.logger.error('ledger: refused an invalid risk record');
      return;
    }
    this.riskRecords.set(prKey(sanitized.repository, sanitized.pullRequest), sanitized);
  }

  setPrioritySetter(issueKey: string, label: string, by: string): boolean {
    issueKey = issueKey.toLowerCase();
    label = label.toLowerCase();
    by = by.toLowerCase();
    const setters = this.prioritySetters.get(issueKey) ?? {};
    if (Object.hasOwn(setters, label) && setters[label] === by) return false;
    // Define an own property even when the label is __proto__.
    Object.defineProperty(setters, label, { value: by, enumerable: true, writable: true, configurable: true });
    this.prioritySetters.set(issueKey, setters);
    return true;
  }

  recordExhaustionSplit(repository: string, number: number): void {
    const key = exhaustionSplitKey(repository, number);
    if (key === undefined || this.exhaustionSplits.has(key)) return;
    this.exhaustionSplits.set(key, true);
  }

  hasExhaustionSplit(repository: string, number: number): boolean {
    const key = exhaustionSplitKey(repository, number);
    return key === undefined ? false : this.exhaustionSplits.has(key);
  }

  clearPrioritySetter(issueKey: string, label: string): boolean {
    issueKey = issueKey.toLowerCase();
    label = label.toLowerCase();
    const setters = this.prioritySetters.get(issueKey);
    if (!setters || !Object.hasOwn(setters, label)) return false;
    delete setters[label];
    if (Object.keys(setters).length === 0) this.prioritySetters.delete(issueKey);
    return true;
  }

  // The tickets ("repo#n") every job of which is marked closed (see markClosed). This is the one definition of "closed": a reopened issue
  // starts a new unmarked job and is open again. A legacy job with a bare key (no ":label") cannot be marked, so it does not keep a ticket open.
  closedTickets(): Set<string> {
    const closed = new Map<string, boolean>();
    for (const job of this.list()) {
      const colon = job.key.indexOf(':');
      const key = colon === -1 ? job.key : job.key.slice(0, colon);
      closed.set(key, (closed.get(key) ?? true) && (colon === -1 || Boolean(job.archived_view)));
    }
    return new Set([...closed].filter(([, isClosed]) => isClosed).map(([key]) => key));
  }

  isClosed(ticket: string): boolean {
    return this.closedTickets().has(ticket);
  }

  async load(now = Date.now()): Promise<void> {
    let text: string;
    try {
      text = await this.files.readText(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const ledger = decodeLedger(migrate(JSON.parse(text), this.file));
    if (!ledger.ok) throw Error('Invalid job store');
    const content = ledger.value;
    const drop = (collection: string, key: string) =>
      this.logger.error('ledger: dropped an invalid entry of ' + collection + ' (' + key + ')');
    content.jobs.forEach((value, index) => {
      const row = decodePersistedJob(value);
      if (!row.ok) return drop('jobs', String(index));
      const job = row.value;
      const authorization = job.releaseAuthorization;
      if (Object.hasOwn(job, 'releaseAuthorization')) {
        // Migrate old release records before stripping malformed proof; this row must never start on an ordinary route.
        job.heldRelease = true;
        const decoded = decodeReleaseAuthorization(authorization);
        if (decoded.ok) job.releaseAuthorization = decoded.value;
        else {
          drop('release_authorization', String(index));
          delete job.releaseAuthorization;
        }
      }
      this.jobs.set(job.id, job as unknown as Job);
    });
    this.loadAudit(content.audit, now);
    for (const collection of [...COLLECTIONS, JobStore.DECISIONS])
      collection.load(this, content?.[collection.file], drop);
    // Setters recorded before #357 (`priority_setters`) may name a human who only edited an issue that already had the label, so they carry
    // no proof: only `@control` entries are taken over. A human label counts again once it is removed and added.
    const legacy = content?.priority_setters;
    if (isObject(legacy) && !Array.isArray(legacy)) {
      for (const [issue, setters] of Object.entries(legacy as Record<string, unknown>)) {
        if (!isObject(setters) || Array.isArray(setters)) continue;
        for (const [label, by] of Object.entries(setters as Record<string, unknown>)) {
          if (
            by === '@control' &&
            !Object.hasOwn(this.prioritySetters.get(issue.toLowerCase()) ?? {}, label.toLowerCase())
          )
            this.setPrioritySetter(issue, label, by);
        }
      }
    }
  }
  list(status?: JobStatus | true): Job[] {
    const all = [...this.jobs.values()].sort((a, b) => a.created - b.created);
    return status ? all.filter((job) => ACTIVE.has(job.status) && (status === true || job.status === status)) : all;
  }
  getLabels(issueKey: string): string[] | null {
    return this.labels.get(issueKey)?.labels ?? null;
  }
  setLabels(issueKey: string, labels: string[], now = Date.now()): boolean {
    const previous = this.getLabels(issueKey);
    const changed =
      !previous || previous.length !== labels.length || previous.some((name: string, i: number) => name !== labels[i]);
    this.labels.set(issueKey, { labels, seen: now });
    return changed;
  }
  noted(key: string): boolean {
    return this.dedupe.has(key);
  }
  note(key: string, now = Date.now()): void {
    this.dedupe.set(key, now);
  }
  activeByKey(key: string): Job | undefined {
    return this.list(true).find((job) => job.key === key);
  }
  // A fact about a ticket (merged, blocked, split) is kept on its newest job; the summary on the status page reads it from there.
  // `ticket` is the ledger key without the label: "repo#issue", or "repo!pr<n>" for a dependency bot's pull request.
  noteTicket(
    ticket: string,
    patch: Partial<Pick<Job, 'merged_at' | 'merged_by' | 'blocked_at' | 'split_at' | 'closed_seen_at'>>,
  ): boolean {
    const prefix = ticket + ':';
    const jobsOfTicket = this.list().filter((job) => job.key.startsWith(prefix));
    const newest = jobsOfTicket.at(-1);
    if (!newest) return false;
    // A merge ForgeHands did itself is not taken for a human's when the push event of that very merge arrives first.
    if (patch.merged_by === 'human' && jobsOfTicket.some((job) => job.merged_at)) return false;
    Object.assign(newest, patch);
    return true;
  }
  // The issue (ledger key without the label) is closed in the forge: mark its jobs for the status page. Jobs that run or are queued keep
  // their state, so work that is still going on is never hidden. Returns whether something changed.
  markClosed(ticket: string): boolean {
    let changed = false;
    for (const job of this.list().filter(
      (entry) =>
        entry.key.startsWith(ticket + ':') &&
        entry.status !== 'running' &&
        entry.status !== 'queued' &&
        !entry.archived_view,
    )) {
      job.archived_view = true;
      changed = true;
    }
    // An epic's gap record goes when the epic is closed, whoever closed it: once it was handed to the human, no review or sweep looks at it
    // again, and the record would stay for good.
    if (this.epicGaps.delete(ticket.toLowerCase())) changed = true;
    if (this.scopeRequests.delete(ticket.toLowerCase())) changed = true;
    return changed;
  }
  // The ledger sync asked the forge about this ticket at `now`: every job of the ticket keeps it (the oldest-checked ticket is asked first).
  noteChecked(ticket: string, now: number): void {
    for (const job of this.list().filter((entry) => entry.key.startsWith(ticket + ':'))) job.synced_at = now;
  }
  // The issue ("repo#n") is deleted in the forge (see LedgerSync): it leaves the status page's open list, as closed.
  isDeletedInForge(ticket: string): boolean {
    return this.deletedInForge.has(ticket.toLowerCase());
  }
  // Marks an issue deleted in the forge: its waiting and queued jobs end as `deleted` (no comment, no hand-over), its other jobs are closed for the
  // status page, and the jobs that wait for it are released from it (a deleted issue cannot be waited for). Returns the number of jobs dropped.
  markDeletedInForge(ticket: string, now: number): number {
    const name = ticket.toLowerCase();
    const number = issueOfKey(name);
    const repository = repositoryOfKey(name);
    this.deletedInForge.set(name, now);
    this.goneChecks.delete(name);
    let dropped = 0;
    for (const job of this.jobs.values()) {
      if (job.key.toLowerCase().split(':')[0] !== name || (job.status !== 'waiting' && job.status !== 'queued'))
        continue;
      Object.assign(job, { status: 'deleted', finished: now, result: 'deleted' });
      delete job.waiting_for;
      delete job.waiting_for_local;
      delete job.waiting_for_files;
      dropped += 1;
    }
    this.markClosed(ticket);
    for (const job of this.jobs.values()) {
      if (
        job.status !== 'waiting' ||
        job.waiting_for_run ||
        job.event?.repository?.full_name?.toLowerCase() !== repository
      )
        continue;
      const waitingFor = job.waiting_for ?? [];
      const waitingFiles = job.waiting_for_files ?? [];
      if (!waitingFor.includes(number) && !waitingFiles.includes(number)) continue;
      const left = waitingFor.filter((n) => n !== number);
      const leftFiles = waitingFiles.filter((n) => n !== number);
      if (left.length) {
        job.waiting_for = left;
        if (job.waiting_for_local) job.waiting_for_local = job.waiting_for_local.filter((n) => n !== number);
      } else {
        delete job.waiting_for;
        delete job.waiting_for_local;
      }
      if (leftFiles.length) job.waiting_for_files = leftFiles;
      else delete job.waiting_for_files;
      if (!left.length && !leftFiles.length) job.status = 'queued';
    }
    return dropped;
  }
  add(job: NewJob): Job {
    const record: Job = { id: randomUUID(), attempts: 0, ...job };
    this.jobs.set(record.id, record);
    return record;
  }
  remove(id: string): void {
    this.jobs.delete(id);
  }
  recordAttempt(attempt: AttemptRecord): void {
    const decoded = decodeAttempt(attempt);
    if (!decoded.ok) {
      this.logger.error('ledger: refused an invalid attempt');
      return;
    }
    const record = decoded.value;
    if (this.attempts.some((other) => other.jobKey === record.jobKey && other.conversationId === record.conversationId))
      return;
    this.attempts.push(record);
  }
  updateAttempt(jobKey: string, conversationId: string, patch: AttemptPatch): void {
    const index = this.attempts.findIndex(
      (record) => record.jobKey === jobKey && record.conversationId === conversationId,
    );
    if (index < 0) return;
    const record = this.attempts[index];
    const candidate = decodeAttempt({
      ...record,
      ...(record.finishedAt === null
        ? {
            finishedAt: patch.finishedAt ?? record.finishedAt,
            terminalReason: patch.terminalReason ?? record.terminalReason,
            infrastructureKind: patch.infrastructureKind ?? record.infrastructureKind,
            tokens: patch.tokens ?? record.tokens,
            costAmount: patch.costAmount ?? record.costAmount,
            costCurrency: patch.costCurrency ?? record.costCurrency,
          }
        : {}),
      requestedModel: record.requestedModel ?? patch.requestedModel ?? null,
      actualModel: record.actualModel ?? patch.actualModel ?? null,
      actualProvider: record.actualProvider ?? patch.actualProvider ?? null,
      reviewVerdict: record.reviewVerdict ?? patch.reviewVerdict ?? null,
    });
    if (candidate.ok) this.attempts[index] = candidate.value;
  }
  listAttempts(now = Date.now()): AttemptRecord[] {
    return retainedAttempts(this.attempts, now).map((record) => ({
      ...record,
      tokens: record.tokens === null ? null : { ...record.tokens },
    }));
  }
  getDecision(id: string): DecisionRecord | null {
    const record = this.decisions.get(id);
    return record ? structuredClone(record) : null;
  }

  listDecisions(): DecisionRecord[] {
    return [...this.decisions.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((record) => structuredClone(record));
  }

  createDecision(request: DecisionRequest, now = Date.now()): Promise<DecisionResult> {
    return this.transact(async () => {
      const decoded = decodeDecisionRequest(request);
      if (!decoded.ok) return { ok: false, reason: 'invalid' };
      const parsed = decoded.value;
      const current = this.getDecision(parsed.id);
      if (current) return { ok: false, reason: 'exists', current };
      return this.commitDecision(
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

  updateDecision(
    id: string,
    expectedVersion: number,
    update: { status?: DecisionStatus; resolution?: DecisionResolution; continuation?: Partial<DecisionContinuation> },
    now = Date.now(),
  ): Promise<DecisionResult> {
    return this.transact(async () => {
      const current = this.decisions.get(id);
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
      return record.ok ? this.commitDecision(record.value, now) : { ok: false, reason: 'invalid' };
    });
  }

  // Readers observe the previous map until the atomic rename succeeds.
  private async commitDecision(record: DecisionRecord, now: number): Promise<DecisionResult> {
    const next = new Map(this.decisions);
    next.set(record.id, record);
    this.staged = next;
    try {
      await this.write(now);
    } finally {
      this.staged = null;
    }
    this.decisions = next;
    return { ok: true, record: structuredClone(record) };
  }

  private transact<T>(run: () => T | Promise<T>): Promise<T> {
    const result = this.writes.catch(() => {}).then(run);
    this.writes = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  /**
   * Change one meta fact and write it: `mutate` gets a copy and returns the new value (undefined removes the key, META_UNCHANGED skips the write
   * and resolves false). A failed write brings the old value back (or deletes a new key) and throws; commits and rollbacks share one queue.
   */
  commitMeta<K extends keyof LedgerMeta>(
    key: K,
    mutate: (draft: LedgerMeta[K] | undefined) => LedgerMeta[K] | undefined | typeof META_UNCHANGED,
    now = Date.now(),
  ): Promise<boolean> {
    return this.transact(async () => {
      const meta = this.ledgerMeta;
      const existed = Object.hasOwn(meta, key);
      const previous = meta[key];
      const next = mutate(cloneMeta(previous));
      if (next === META_UNCHANGED) return false;
      if (next === undefined) delete meta[key];
      else meta[key] = next;
      try {
        await this.write(now);
      } catch (error) {
        if (existed) meta[key] = previous;
        else delete meta[key];
        throw error;
      }
      return true;
    });
  }

  persist(now = Date.now()): Promise<void> {
    this.writes = this.writes.catch(() => {}).then(() => this.write(now));
    return this.writes;
  }

  /** Writes the ledger file. Public as the one seam where a test makes the disk fail or counts writes; production code goes through persist or commitMeta. */
  async write(now: number): Promise<void> {
    const expired = (job: Job) => !ACTIVE.has(job.status) && (job.finished || job.created) < now - KEEP_MS;
    // A pending scope request still needs the originating worker's context.
    const pinnedWorkers = new Set<string>();
    for (const request of this.scopeRequests.values()) {
      if (request.phase === 'pending' || request.phase === 'planning') pinnedWorkers.add(request.jobId);
    }
    for (const [id, job] of this.jobs) {
      if (!expired(job) || pinnedWorkers.has(id)) continue;
      // This dedicated, persisted job identity is the once-per-PR/head claim, not an ordinary run-history entry.
      if (job.event?.same_head_review && /:same-head-review:[1-9]\d*:(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(job.key))
        continue;
      this.jobs.delete(id);
    }
    // A claim kept past normal retention must not extend the lifetime of unrelated ticket-scoped records.
    const held = new Set(
      [...this.jobs.values()].filter((job) => !expired(job)).map((job) => job.key.toLowerCase().split(':')[0]),
    );
    // Capture the audit batch before the first I/O: a record staged while the rename is in flight belongs to the next write.
    const batchEvents = this.pendingAuditEvents.slice();
    const batchGaps = this.pendingAuditGaps.slice();
    const audit = this.auditForWrite(batchEvents, batchGaps, now);
    const content: Record<string, unknown> = {
      version: LEDGER_VERSION,
      jobs: [...this.jobs.values()],
      audit,
    };
    for (const collection of [...COLLECTIONS, JobStore.DECISIONS]) {
      collection.prune(this, now, held);
      content[collection.file] = collection.save(this);
    }
    try {
      await this.files.writeText(this.file, JSON.stringify(content));
    } catch (error) {
      // Keep the batch retryable, but mark that a commit attempt failed so the next successful write explains the history gap.
      this.noteAuditDiagnostic('write_failed');
      if (!this.pendingAuditGaps.some((gap) => gap.kind === 'write_failed'))
        this.pendingAuditGaps.push({ kind: 'write_failed' });
      throw error;
    }
    // Only a completed rename may publish the batch. The arrays prepared for serialization are the committed state now; assigning them keeps
    // large batches off the `push(...items)` argument limit. Any additions made during I/O stay pending for the next write.
    this.auditEvents = audit.events;
    this.auditGaps = audit.gaps;
    this.pendingAuditEvents.splice(0, batchEvents.length);
    this.pendingAuditGaps.splice(0, batchGaps.length);
    this.auditHighWaterSequence = audit.highWaterSequence;
    this.refreshAuditRetention();
  }
}

// The version of the ledger file this code writes and reads.
export const LEDGER_VERSION = 7;

// The steps from one version of the ledger file to the next: MIGRATIONS[n] turns a version n file into a version n + 1 file. A change to the
// file format bumps LEDGER_VERSION and adds its step here, with a test that loads a file of the old version (test/ledger-file.test.ts).
const MIGRATIONS: Record<number, (content: Json) => Json> = {
  2: (content) => content,
  3: (content) => content,
  // A job that waits for numbers and has no `waiting_for_local` is one from before the verified same-repository subset existed. Nothing of it is
  // verified, so it gets the empty subset; the scheduler writes the real one the next time it reads the job's dependencies.
  4: (content) => ({
    ...content,
    jobs: Array.isArray(content.jobs)
      ? content.jobs.map((job: Json) =>
          isObject(job) &&
          Array.isArray(job.waiting_for) &&
          job.waiting_for.length &&
          job.waiting_for_local === undefined
            ? { ...job, waiting_for_local: [] }
            : job,
        )
      : content.jobs,
  }),
  // Older ledgers kept no audit timeline. A `legacy` gap says so explicitly instead of pretending the jobs were audit records.
  5: (content) =>
    isObject(content) && content.audit !== undefined
      ? content
      : {
          ...content,
          audit: { events: [], gaps: [{ kind: 'legacy' }], retainedFromSequence: 1, highWaterSequence: 0 },
        },
  // Holds keep their shape: the risk fields (risk_merge_base, risk_policy_revision) are optional and only enforced risk holds write them.
  6: (content) => content,
};

// Brings a parsed ledger file to LEDGER_VERSION. Every object file since v0.2.5 says `version: 2`; one without a version is still taken as 2, as it
// was read before versions were checked, and then migrated. A file of a newer ForgeHands stops the start: reading it would drop what this version does not know,
// and the next save would write that loss to disk.
function migrate(content: Json, file: string): Json {
  if (!isObject(content) || Array.isArray(content)) return content;
  let version = content.version ?? 2;
  if (!Number.isSafeInteger(version) || version < 1)
    throw Error('Invalid job store: version ' + JSON.stringify(content.version));
  if (version > LEDGER_VERSION) {
    throw Error(
      'The ledger ' +
        file +
        ' was written by a newer ForgeHands (version ' +
        version +
        ', this one reads up to ' +
        LEDGER_VERSION +
        '). ' +
        'Start the newer release again, or move the file away to start with an empty ledger.',
    );
  }
  while (version < LEDGER_VERSION) {
    const step = MIGRATIONS[version];
    if (!step) throw Error('Invalid job store: no migration from version ' + version);
    content = step(content);
    version += 1;
  }
  return content;
}

// One collection of the ledger file besides the jobs: how it is read (with what counts as valid), pruned and written.
interface Collection {
  file: string;
  load(store: JobStore, raw: unknown, drop: (collection: string, key: string) => void): void;
  prune(store: JobStore, now: number, held: Set<string>): void;
  save(store: JobStore): unknown;
}
// When a record goes: `age` reads its time and drops it after KEEP_MS, `held` keeps it while a job of its ticket (the key) is in the ledger.
type Keep<T> = { age: (value: T) => number } | 'held' | 'kept';

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null;

// Validate only the envelope and the legacy row identity. Compatibility intentionally does not require
// every field of a Job to be present in older ledgers; collections still make their own drop decisions.
const decodeLedger: Decoder<{ jobs: unknown[] } & Record<string, unknown>> = (value) => {
  if (!isObject(value)) return decodeIssue('invalid_type');
  if (!Array.isArray(value.jobs)) return decodeIssue('invalid_type', ['jobs']);
  return { ok: true, value };
};

type PersistedJobRow = Record<string, unknown> & { id: string };
const decodePersistedJob: Decoder<PersistedJobRow> = (value) => {
  if (!isObject(value)) return decodeIssue('invalid_type');
  if (typeof value.id !== 'string' || !value.id) return decodeIssue('invalid_format', ['id']);
  return { ok: true, value };
};

// This validates persisted evidence shape only; it cannot establish release authorization.
const decodeReleaseAuthorization: Decoder<ReleaseAuthorization> = (value) => {
  if (!isObject(value) || Array.isArray(value)) return decodeIssue('invalid_type');
  for (const key of ['repository', 'label', 'login', 'deliveryId'] as const) {
    if (typeof value[key] !== 'string' || !value[key].trim()) return decodeIssue('invalid_format', [key]);
  }
  if (!Number.isSafeInteger(value.issue) || value.issue <= 0) return decodeIssue('invalid_format', ['issue']);
  const { repository, issue, label, login, deliveryId } = value;
  return { ok: true, value: { repository, issue, label, login, deliveryId } };
};

// A collection kept as a map in the store and as an object in the file.
function mapOf<T>(
  file: string,
  get: (store: JobStore) => Map<string, T>,
  valid: (value: Json, key: string) => boolean,
  keep: Keep<T>,
  optional = false,
): Collection {
  return {
    file,
    load(store, raw, drop) {
      if (!isObject(raw)) return;
      for (const [key, value] of Object.entries(raw)) {
        if (valid(value, key)) get(store).set(key, value as T);
        else drop(file, key);
      }
    },
    prune(store, now, held) {
      if (keep === 'kept') return;
      for (const [key, value] of get(store)) {
        if (keep === 'held' ? !held.has(key) : keep.age(value) < now - KEEP_MS) get(store).delete(key);
      }
    },
    save: (store) => (optional && !get(store).size ? undefined : Object.fromEntries(get(store))),
  };
}

// A collection kept as a list, in the store and in the file, pruned by age.
function listOf<T>(
  file: string,
  get: (store: JobStore) => T[],
  set: (store: JobStore, list: T[]) => void,
  valid: (value: Json) => boolean,
  age: (value: T) => number,
): Collection {
  return {
    file,
    load(store, raw, drop) {
      if (!Array.isArray(raw)) return;
      set(store, raw.filter((value, index) => valid(value) || (drop(file, String(index)), false)) as T[]);
    },
    prune: (store, now) =>
      set(
        store,
        get(store).filter((value) => age(value) >= now - KEEP_MS),
      ),
    save: (store) => get(store),
  };
}

const number = (value: unknown): value is number => typeof value === 'number';
const string = (value: unknown): value is string => typeof value === 'string';

// The meta facts: each one is read only when it has its expected shape, anything else in the file is left out.
const CLONE_BREAKER_STATES: BreakerState[] = ['closed', 'open', 'half_open'];
const notNegative = (value: unknown): value is number => number(value) && Number.isFinite(value) && value >= 0;
const nullable = (value: unknown, valid: (entry: unknown) => boolean): boolean => value === null || valid(value);
const decodeE2eRunning: Decoder<E2eRunningRecord> = (value) => {
  if (!isObject(value)) return decodeIssue('invalid_type');
  if (!string(value.version)) return decodeIssue('invalid_type', ['version']);
  if (!string(value.repository)) return decodeIssue('invalid_type', ['repository']);
  if (!['start', 'manual'].includes(value.trigger as string)) return decodeIssue('unexpected_value', ['trigger']);
  if (!notNegative(value.started)) return decodeIssue('invalid_format', ['started']);
  if (!Number.isSafeInteger(value.firstTicket) || (value.firstTicket as number) < 1)
    return decodeIssue('invalid_format', ['firstTicket']);
  if (!string(value.defaultBranch)) return decodeIssue('invalid_type', ['defaultBranch']);
  if (!string(value.startTree)) return decodeIssue('invalid_type', ['startTree']);
  if (!nullable(value.scenario, string)) return decodeIssue('invalid_type', ['scenario']);
  return { ok: true, value: value as E2eRunningRecord };
};
const decodeE2eInterrupted: Decoder<E2eInterruptedRecord> = (value) => {
  const running = decodeE2eRunning(value);
  if (!running.ok) return running;
  const interrupted = running.value as E2eInterruptedRecord;
  if (!notNegative(interrupted.interrupted)) return decodeIssue('invalid_format', ['interrupted']);
  return { ok: true, value: interrupted };
};
// A ledger without the breaker is a closed breaker; a broken one is left out so that the run starts closed instead of acting on junk.
const decodeCloneBreaker: Decoder<CloneBreakerRecord> = (value) => {
  if (!isObject(value)) return decodeIssue('invalid_type');
  if (!CLONE_BREAKER_STATES.includes(value.state)) return decodeIssue('unexpected_value', ['state']);
  if (!notNegative(value.incident)) return decodeIssue('invalid_format', ['incident']);
  if (!nullable(value.opened_at, notNegative)) return decodeIssue('invalid_format', ['opened_at']);
  if (!nullable(value.retry_at, notNegative)) return decodeIssue('invalid_format', ['retry_at']);
  if (typeof value.notified !== 'boolean') return decodeIssue('invalid_type', ['notified']);
  if (
    !nullable(
      value.trial,
      (trial) =>
        isObject(trial) &&
        string(trial.owner) &&
        nullable(trial.conversation, string) &&
        notNegative(trial.started) &&
        notNegative(trial.deadline),
    )
  )
    return decodeIssue('invalid_format', ['trial']);
  if (!Array.isArray(value.failures)) return decodeIssue('invalid_type', ['failures']);
  const invalid = value.failures.findIndex(
    (failure: Json) =>
      !(
        isObject(failure) &&
        CLONE_FAILURE_CLASSES.includes(failure.class) &&
        string(failure.repository) &&
        notNegative(failure.at) &&
        string(failure.conversation)
      ),
  );
  if (invalid !== -1) return decodeIssue('invalid_format', ['failures', invalid]);
  return { ok: true, value: value as CloneBreakerRecord };
};

const decodeControlRecord: Decoder<ControlRecord> = (value) => {
  if (!isObject(value)) return decodeIssue('invalid_type');
  if (!string(value.scope)) return decodeIssue('invalid_type', ['scope']);
  if (!['drain', 'pause', 'resume'].includes(value.action)) return decodeIssue('unexpected_value', ['action']);
  if (
    !string(value.since) ||
    !Number.isFinite(Date.parse(value.since)) ||
    new Date(Date.parse(value.since)).toISOString() !== value.since
  )
    return decodeIssue('invalid_format', ['since']);
  if (!string(value.actor)) return decodeIssue('invalid_type', ['actor']);
  if (!string(value.reason)) return decodeIssue('invalid_type', ['reason']);
  return { ok: true, value: value as ControlRecord };
};
// A provider breaker missing from the ledger starts closed; a malformed tier is dropped so one bad entry cannot poison the rest.
function isProviderBreaker(value: unknown): value is ProviderBreakerRecord {
  if (!isObject(value) || !CLONE_BREAKER_STATES.includes(value.state)) return false;
  if (!nullable(value.opened_at, notNegative) || !nullable(value.retry_at, notNegative)) return false;
  if (
    !nullable(
      value.trial,
      (trial) =>
        isObject(trial) &&
        string(trial.owner) &&
        nullable(trial.conversation, string) &&
        notNegative(trial.started) &&
        notNegative(trial.deadline),
    )
  )
    return false;
  return (
    Array.isArray(value.failures) &&
    value.failures.every(
      (failure: Json) => isObject(failure) && string(failure.conversation) && notNegative(failure.at),
    )
  );
}

// `control` is additive ledger metadata; keep the version and migrations unchanged.
const META: Collection = {
  file: 'meta',
  load(store, raw, drop) {
    if (!isObject(raw)) return;
    if (string(raw.digest_sent)) store.ledgerMeta.digest_sent = raw.digest_sent;
    if (typeof raw.reminder_sent === 'number' && Number.isSafeInteger(raw.reminder_sent) && raw.reminder_sent >= 0)
      store.ledgerMeta.reminder_sent = raw.reminder_sent;
    if (isObject(raw.idle_alert)) {
      const { since, alerted } = raw.idle_alert;
      if (
        (since === null || (typeof since === 'number' && Number.isSafeInteger(since) && since >= 0)) &&
        typeof alerted === 'boolean'
      )
        store.ledgerMeta.idle_alert = { since, alerted };
    }
    if (isObject(raw.e2e)) {
      const e2e: E2eLedger = {};
      if (string(raw.e2e.version)) Object.assign(e2e, raw.e2e);
      if (raw.e2e.running !== undefined) {
        const running = decodeE2eRunning(raw.e2e.running);
        if (!running.ok) throw Error('Invalid job store: meta.e2e.running is malformed');
        e2e.running = running.value;
      }
      if (raw.e2e.interrupted !== undefined) {
        const interrupted = decodeE2eInterrupted(raw.e2e.interrupted);
        if (!interrupted.ok) throw Error('Invalid job store: meta.e2e.interrupted is malformed');
        e2e.interrupted = interrupted.value;
      }
      if (string(raw.e2e.version) || e2e.running || e2e.interrupted) store.ledgerMeta.e2e = e2e;
    }
    const breaker = decodeCloneBreaker(raw.clone_breaker);
    if (breaker.ok) store.ledgerMeta.clone_breaker = breaker.value;
    if (isObject(raw.provider_breakers)) {
      const breakers: Record<string, ProviderBreakerRecord> = Object.create(null);
      for (const [tier, value] of Object.entries(raw.provider_breakers)) {
        if (isProviderBreaker(value))
          Object.defineProperty(breakers, tier, { value, enumerable: true, writable: true, configurable: true });
        else drop('meta.provider_breakers', tier);
      }
      if (Object.keys(breakers).length) store.ledgerMeta.provider_breakers = breakers;
    }
    if (raw.control_limits !== undefined) {
      const limits = decodeRuntimeLimitRecord(raw.control_limits);
      if (limits) store.ledgerMeta.control_limits = limits;
      else drop('meta.control_limits', 'control_limits');
    }
    if (raw.limit_override !== undefined) {
      const override = decodeLimitRecord(raw.limit_override);
      if (override.ok) store.ledgerMeta.limit_override = override.value;
      else drop('meta.limit_override', 'limit_override');
    }
    if (isObject(raw.control)) {
      const control: Record<string, ControlRecord> = {};
      for (const [key, value] of Object.entries(raw.control)) {
        const validKey =
          key === 'global' ||
          (key.startsWith('repository:') &&
            /^[^/]+\/[^/]+$/.test(key.slice(11)) &&
            key.slice(11) === key.slice(11).toLowerCase()) ||
          (key.startsWith('route:') && key.length > 6);
        if (!validKey) continue;
        const decoded = decodeControlRecord(value);
        if (decoded.ok && decoded.value.scope === key) control[key] = decoded.value;
      }
      if (Object.keys(control).length) store.ledgerMeta.control = control;
    }
  },
  prune() {},
  save: (store) => {
    const { control, provider_breakers, ...meta } = store.meta;
    const saved: LedgerMeta = { ...meta };
    if (control && Object.keys(control).length) saved.control = control;
    if (provider_breakers && Object.keys(provider_breakers).length) saved.provider_breakers = provider_breakers;
    return saved;
  },
};

// Beyond the cap, keep the newest starts (later insertion wins ties), but return them in insertion order.
function retainedAttempts(attempts: AttemptRecord[], now: number): AttemptRecord[] {
  const recent = attempts.filter((record) => (record.finishedAt ?? record.startedAt) >= now - KEEP_MS);
  if (recent.length <= ATTEMPTS_MAX) return recent;
  const newest = recent
    .map((record, index) => ({ record, index }))
    .sort((a, b) => b.record.startedAt - a.record.startedAt || b.index - a.index)
    .slice(0, ATTEMPTS_MAX);
  const survivors = new Set(newest.map((entry) => entry.index));
  return recent.filter((_, index) => survivors.has(index));
}
// The attempts: invalid entries are dropped on load, a repeated (jobKey, conversationId) keeps its first record, and only the allowlisted fields are saved.
const ATTEMPTS: Collection = {
  file: 'attempts',
  load(store, raw, drop) {
    if (!Array.isArray(raw)) return;
    const kept: AttemptRecord[] = [];
    raw.forEach((entry, index) => {
      const decoded = decodeAttempt(entry);
      if (!decoded.ok) return drop('attempts', String(index));
      const record = decoded.value;
      if (kept.some((other) => other.jobKey === record.jobKey && other.conversationId === record.conversationId))
        return;
      kept.push(record);
    });
    store.attempts = retainedAttempts(kept, Date.now());
  },
  prune: (store, now) => {
    store.attempts = retainedAttempts(store.attempts, now);
  },
  save: (store) => store.attempts.map(sanitizeAttempt).filter(Boolean),
};
// The same literal path contract as the scope hand-back parser. Ledger input is canonical or rejected, never repaired.
function scopeRequestPath(path: unknown): path is string {
  return (
    string(path) &&
    path === path.trim() &&
    !/^[a-z]:/i.test(path) &&
    !/[\\,`*?\[\]{}\p{Cc}]/u.test(path) &&
    path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')
  );
}

function decodeScopeRequestRecord(key: string, value: unknown): DecodeResult<ScopeRequestRecord> {
  if (!string(key) || key !== key.toLowerCase() || /\s/.test(key) || !/^[^\/#\\!:]+\/[^\/#\\!:]+#[1-9]\d*$/.test(key))
    return decodeIssue('invalid_format');
  if (!isObject(value) || Array.isArray(value)) return decodeIssue('invalid_type');
  const { jobId, paths, phase, plannerJobId, restartJobId } = value;
  const nonblank = (id: unknown): id is string => string(id) && Boolean(id.trim());
  if (!nonblank(jobId)) return decodeIssue('invalid_format', ['jobId']);
  if (!['pending', 'planning', 'extended', 'blocked'].includes(phase))
    return decodeIssue('unexpected_value', ['phase']);
  if (Object.hasOwn(value, 'plannerJobId') && !nonblank(plannerJobId))
    return decodeIssue('invalid_format', ['plannerJobId']);
  if (Object.hasOwn(value, 'restartJobId') && !nonblank(restartJobId))
    return decodeIssue('invalid_format', ['restartJobId']);
  if (!Array.isArray(paths)) return decodeIssue('invalid_type', ['paths']);
  if (paths.length < 1 || paths.length > 20 || new Set(paths).size !== paths.length)
    return decodeIssue('invalid_format', ['paths']);
  const invalidPath = Array.from(paths).findIndex((path) => !scopeRequestPath(path));
  if (invalidPath !== -1) return decodeIssue('invalid_format', ['paths', invalidPath]);
  return {
    ok: true,
    value: {
      jobId,
      paths: [...paths],
      phase,
      ...(nonblank(plannerJobId) ? { plannerJobId } : {}),
      ...(nonblank(restartJobId) ? { restartJobId } : {}),
    },
  };
}

// A scope hold outlives its jobs. Omit an empty optional collection to keep existing ledger files unchanged.
const SCOPE_REQUESTS: Collection = {
  file: 'scope_requests',
  load(store, raw, drop) {
    if (!isObject(raw) || Array.isArray(raw)) return;
    for (const [key, value] of Object.entries(raw)) {
      const decoded = decodeScopeRequestRecord(key, value);
      if (decoded.ok) store.scopeRequests.set(key, decoded.value);
      else drop('scope_requests', key);
    }
  },
  prune() {},
  save(store) {
    const entries = [...store.scopeRequests].flatMap(([key, value]) => {
      const decoded = decodeScopeRequestRecord(key, value);
      return decoded.ok ? [[key, decoded.value] as const] : [];
    });
    return entries.length ? Object.fromEntries(entries) : undefined;
  },
};

function riskRecordAtKey(store: JobStore, key: string, value: unknown): RiskRecord | null {
  const record = sanitizeRiskRecord(value);
  if (!record) return null;
  return key === prKey(record.repository, record.pullRequest) ? record : null;
}

function cappedRiskRecords(records: [string, RiskRecord][]): Map<string, RiskRecord> {
  return new Map(
    records
      .sort(([aKey, a], [bKey, b]) => b.assessedAt - a.assessedAt || (aKey < bKey ? -1 : aKey > bKey ? 1 : 0))
      .slice(0, RISK_RECORD_LIMIT),
  );
}

// Risk snapshots are optional, explanatory data. Never load a row under any
// alias, and never write raw in-memory objects or report untrusted ledger keys.
const RISK_RECORDS: Collection = {
  file: 'risk_records',
  load(store, raw, drop) {
    if (!isObject(raw) || Array.isArray(raw)) {
      if (raw !== undefined) drop('risk_records', 'invalid collection');
      return;
    }
    const records: [string, RiskRecord][] = [];
    for (const [key, value] of Object.entries(raw)) {
      const record = riskRecordAtKey(store, key, value);
      if (record) records.push([key, record]);
      else drop('risk_records', 'invalid record');
    }
    store.riskRecords = cappedRiskRecords(records);
  },
  prune(store, now) {
    const records: [string, RiskRecord][] = [];
    for (const [key, value] of store.riskRecords) {
      const record = riskRecordAtKey(store, key, value);
      if (record && record.assessedAt >= now - RISK_RECORD_KEEP_MS) records.push([key, record]);
    }
    store.riskRecords = cappedRiskRecords(records);
  },
  save: (store) => {
    const retained = cappedRiskRecords([...store.riskRecords]);
    return retained.size ? Object.fromEntries(retained) : undefined;
  },
};

// Every collection of the ledger file, in the order the file lists them. A new collection is one line here (and its field on JobStore).
const COLLECTIONS: Collection[] = [
  mapOf<OperatorRecord>(
    'operator_tickets',
    (s) => s.operatorTickets,
    (v) => isObject(v) && number(v.issue) && string(v.title),
    'kept',
  ),
  mapOf<SeenLabels>(
    'labels',
    (s) => s.labels,
    (v) => isObject(v) && Array.isArray(v.labels),
    { age: (v) => v.seen },
  ),
  // Only setters proven by a label-change delivery (#357) are kept under this name; see load() for the older `priority_setters`.
  mapOf<Record<string, string>>(
    'priority_setters_proven',
    (s) => s.prioritySetters,
    (v) => isObject(v) && !Array.isArray(v) && Object.values(v).every(string),
    'kept',
  ),
  mapOf<number>('deleted_in_forge', (s) => s.deletedInForge, number, 'held'),
  mapOf<number>('gone_checks', (s) => s.goneChecks, number, 'held'),
  META,
  mapOf<number>('dedupe', (s) => s.dedupe, number, { age: (v) => v }),
  mapOf<ReviewRoundRecord>(
    'review_rounds',
    (s) => s.reviewRounds,
    (v) => {
      if (
        !isObject(v) ||
        !Number.isFinite(v.at) ||
        !Array.isArray(v.seen) ||
        v.seen.length > REVIEW_HISTORY_LIMIT ||
        !v.seen.every((id: unknown) => string(id) && (id as string).length <= 90)
      )
        return false;
      const previous = v.previous;
      if (
        previous !== undefined &&
        (!isObject(previous) ||
          !string(previous.id) ||
          !v.seen.includes(previous.id) ||
          !string(previous.head) ||
          previous.head.length > 64 ||
          !['review', 'comment'].includes(previous.source) ||
          !string(previous.fingerprint) ||
          previous.fingerprint.length > 64 ||
          !Array.isArray(previous.keys) ||
          previous.keys.length > REVIEW_FINDING_LIMIT ||
          !previous.keys.every((key: unknown) => string(key) && (key as string).length <= REVIEW_FINDING_KEY_LIMIT) ||
          (previous.blockingFindings !== undefined &&
            (!Array.isArray(previous.blockingFindings) ||
              previous.blockingFindings.length > REVIEW_FINDING_LIMIT ||
              !previous.blockingFindings.every(
                (finding: unknown) => string(finding) && (finding as string).length <= REVIEW_FINDING_KEY_LIMIT,
              ))) ||
          (previous.firstHead !== undefined && (!string(previous.firstHead) || previous.firstHead.length > 64)))
      )
        return false;
      const escalation = v.escalation;
      return (
        escalation === undefined ||
        (isObject(escalation) &&
          string(escalation.text) &&
          (escalation.id === undefined || (string(escalation.id) && /^[a-f0-9-]{36}$/.test(escalation.id))) &&
          escalation.text.length <= REVIEW_ESCALATION_TEXT_LIMIT &&
          typeof escalation.posted === 'boolean')
      );
    },
    { age: (v) => v.at },
    true,
  ),
  mapOf<string>(
    'orphan_heads',
    (s) => s.orphanHeads,
    (v) => string(v) && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(v),
    'kept',
    true,
  ),
  mapOf<Hold>(
    'holds',
    (s) => s.holds,
    (v) =>
      isObject(v) &&
      string(v.sha) &&
      // The risk fields come as a pair, or not at all; a legacy hold has neither.
      (v.risk_policy_revision === undefined
        ? v.risk_merge_base === undefined
        : string(v.risk_policy_revision) && (v.risk_merge_base === null || string(v.risk_merge_base))),
    'kept',
  ),
  mapOf<StuckRecord>(
    'stuck',
    (s) => s.stuck,
    (v) => isObject(v) && string(v.sha) && number(v.issue),
    'kept',
  ),
  mapOf<EpicGapRecord>(
    'epic_gaps',
    (s) => s.epicGaps,
    (v) => isObject(v) && number(v.issue) && number(v.replans),
    'kept',
  ),
  mapOf<EpicSweepRecord>(
    'epic_sweeps',
    (s) => s.epicSweeps,
    (v) => isObject(v) && number(v.issue) && number(v.last_closed) && Array.isArray(v.open),
    'kept',
  ),
  mapOf<StalledRecord>(
    'stalled',
    (s) => s.stalled,
    (v) => isObject(v) && number(v.issue) && string(v.run),
    'kept',
  ),
  listOf<MergeRecord>(
    'merges',
    (s) => s.merges,
    (s, l) => {
      s.merges = l;
    },
    (v) => isObject(v) && string(v.repository),
    (v) => v.merged_at,
  ),
  listOf<RevertRecord>(
    'reverts',
    (s) => s.reverts,
    (s, l) => {
      s.reverts = l;
    },
    (v) => isObject(v) && string(v.repository),
    (v) => v.at,
  ),
  listOf<RerunRecord>(
    'reruns',
    (s) => s.reruns,
    (s, l) => {
      s.reruns = l;
    },
    (v) => isObject(v) && string(v.repository),
    (v) => v.at,
  ),
  listOf<FindingRecord>(
    'findings',
    (s) => s.findings,
    (s, l) => {
      s.findings = l;
    },
    (v) => isObject(v) && string(v.reason),
    (v) => v.at,
  ),
  mapOf<FiledFinding>(
    'filed_findings',
    (s) => s.filedFindings,
    (v) => isObject(v) && number(v.issue),
    'kept',
  ),
  mapOf<InfraRetryRecord>(
    'infra_retries',
    (s) => s.infraRetries,
    (v) =>
      isObject(v) &&
      string(v.repository) &&
      string(v.sha) &&
      number(v.retries) &&
      typeof v.handed === 'boolean' &&
      number(v.at),
    { age: (v) => v.at },
  ),
  RISK_RECORDS,
  ATTEMPTS,
  mapOf<true>(
    'exhaustion_splits',
    (store) => store.exhaustionSplits,
    (value, key) => {
      if (value !== true) return false;
      const parts = key.split('#');
      return parts.length === 2 && exhaustionSplitKey(parts[0], Number(parts[1])) === key;
    },
    'kept',
    true,
  ),
  SCOPE_REQUESTS,
];

// The ledger as the services use it: the members they call, nothing else. A service that needs more than this asks for it by name, so the
// set grows on purpose. JobStore keeps the file, its writer and its migrations.
export type JobLedger = Pick<
  JobStore,
  | 'meta'
  | 'activeByKey'
  | 'add'
  | 'auditSnapshot'
  | 'clearPrioritySetter'
  | 'closedTickets'
  | 'commitMeta'
  | 'dedupe'
  | 'epicGaps'
  | 'epicSweeps'
  | 'file'
  | 'filedFindings'
  | 'findings'
  | 'getLabels'
  | 'goneChecks'
  | 'hasExhaustionSplit'
  | 'holds'
  | 'infraRetries'
  | 'isClosed'
  | 'isDeletedInForge'
  | 'labels'
  | 'list'
  | 'listAttempts'
  | 'load'
  | 'markClosed'
  | 'markDeletedInForge'
  | 'merges'
  | 'note'
  | 'noteChecked'
  | 'noted'
  | 'noteTicket'
  | 'operatorTickets'
  | 'orphanHeads'
  | 'persist'
  | 'policyDeferredDispatches'
  | 'prioritySetters'
  | 'recordAttempt'
  | 'recordAudit'
  | 'recordExhaustionSplit'
  | 'remove'
  | 'reruns'
  | 'reverts'
  | 'reviewRounds'
  | 'riskRecords'
  | 'scopeRequests'
  | 'setLabels'
  | 'setPrioritySetter'
  | 'setRiskRecord'
  | 'stalled'
  | 'stuck'
  | 'updateAttempt'
>;
