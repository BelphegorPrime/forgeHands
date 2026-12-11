import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  CLONE_FAILURE_CLASSES,
  REVIEW_HISTORY_LIMIT,
  REVIEW_FINDING_LIMIT,
  REVIEW_FINDING_KEY_LIMIT,
  REVIEW_ESCALATION_TEXT_LIMIT,
} from '../types.ts';
import type {
  AttemptRecord,
  CloneBreakerRecord,
  ControlAction,
  ControlRecord,
  CloneBreakerState,
  E2eLedger,
  E2eRecord,
  E2eRunningRecord,
  E2eInterruptedRecord,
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
  ReviewRoundRecord,
  RerunRecord,
  ScopeRequestRecord,
  RevertRecord,
  StalledRecord,
  StuckRecord,
} from '../types.ts';
import {
  type DecisionContinuation,
  type DecisionRecord,
  type DecisionRequest,
  type DecisionResolution,
  type DecisionStatus,
  decisionContinuationKey,
  parseDecisionRecord,
  parseDecisionRequest,
} from '../types/decision.ts';
import { sanitizeAttempt } from './attempts.ts';
import { sanitizeRiskRecord } from './risk-records.ts';

const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const ATTEMPTS_MAX = 10_000;
const RISK_RECORDS_MAX = 500;
const RISK_RECORDS_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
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
  return `${repository.toLowerCase()}#${number}`;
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

export class JobStore {
  private decisions = new Map<string, DecisionRecord>();
  private staged: Map<string, DecisionRecord> | null = null;

  private static readonly DECISIONS: Collection = {
    file: 'decisions',
    load(store, raw, drop) {
      if (!isObject(raw) || Array.isArray(raw)) return;
      for (const [key, value] of Object.entries(raw)) {
        const record = parseDecisionRecord(value);
        if (record?.id === key) store.decisions.set(key, record);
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
  /** Small facts that must outlive a restart and belong to no job: the date of the last digest (`digest_sent`, YYYY-MM-DD in NOTIFY_TIMEZONE),
   * the end-to-end record (`e2e`) and the clone breaker (`clone_breaker`, see agent/clone-breaker.ts). */
  meta: {
    digest_sent?: string;
    e2e?: E2eLedger;
    clone_breaker?: CloneBreakerRecord;
    provider_breakers?: Record<string, ProviderBreakerRecord>;
    control?: Record<string, ControlRecord>;
  } = {};
  /** Keys of things already done, kept 30 days: a human comment that restarted a run (`comment:<repo>#<n>#<id>`), a notice sent once (`limit:<repo>#<n>:<label>`). */
  dedupe = new Map<string, number>();
  /** Two-key merges on hold (TWO_KEYS_HOLD_MINUTES), per pull request ("repo#pr<n>"). Held until merged, cleared or the pull request changes; never pruned by age. */
  holds = new Map<string, Hold>();
  reviewRounds = new Map<string, ReviewRoundRecord>();
  /** Validated scope hand-backs (lowercase repo#issue), retained independently of the job history. */
  scopeRequests = new Map<string, ScopeRequestRecord>();
  /** Latest explanatory snapshot per PR, keyed by reviewKey(repository, number). */
  riskRecords = new Map<string, RiskRecord>();
  reviewKey(repository: string, number: number): string {
    return repository.toLowerCase() + '#pr' + number;
  }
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

  constructor(file: string, logger: Logger = console) {
    this.file = file;
    this.logger = logger;
  }
  setRiskRecord(record: RiskRecord): void {
    let sanitized: RiskRecord | null = null;
    try {
      if (record && !Array.isArray(record) && typeof record.repository === 'string') {
        sanitized = sanitizeRiskRecord({ ...record, repository: record.repository.toLowerCase() });
      }
    } catch {
      // Ignore malformed inputs even when reading or copying them throws.
    }
    if (!sanitized) {
      this.logger.error('ledger: refused an invalid risk record');
      return;
    }
    this.riskRecords.set(this.reviewKey(sanitized.repository, sanitized.pullRequest), sanitized);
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

  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const content = migrate(JSON.parse(text), this.file);
    if (!Array.isArray(content?.jobs)) throw Error('Invalid job store');
    const drop = (collection: string, key: string) =>
      this.logger.error('ledger: dropped an invalid entry of ' + collection + ' (' + key + ')');
    content.jobs.forEach((job: Json, index: number) => {
      if (!job || typeof job.id !== 'string' || !job.id) return drop('jobs', String(index));
      const authorization = job.releaseAuthorization;
      if (authorization !== undefined) {
        if (
          isObject(authorization) &&
          !Array.isArray(authorization) &&
          [authorization.repository, authorization.label, authorization.login, authorization.deliveryId].every(
            (value) => typeof value === 'string' && value.trim().length > 0,
          ) &&
          Number.isSafeInteger(authorization.issue) &&
          authorization.issue > 0
        ) {
          const { repository, issue, label, login, deliveryId } = authorization;
          job.releaseAuthorization = { repository, issue, label, login, deliveryId };
        } else {
          drop('release_authorization', String(index));
          delete job.releaseAuthorization;
        }
      }
      this.jobs.set(job.id, job as Job);
    });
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
    const number = Number(name.slice(name.lastIndexOf('#') + 1));
    const repository = name.slice(0, name.lastIndexOf('#'));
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
    const record = sanitizeAttempt(attempt);
    if (record === null) {
      this.logger.error('ledger: refused an invalid attempt');
      return;
    }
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
    const candidate = sanitizeAttempt({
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
    if (candidate !== null) this.attempts[index] = candidate;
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
      const parsed = parseDecisionRequest(request);
      if (!parsed) return { ok: false, reason: 'invalid' };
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
      const record = parseDecisionRecord({
        ...current,
        version: current.version + 1,
        status,
        resolution: update.resolution === undefined ? current.resolution : update.resolution,
        continuation: { ...current.continuation, ...update.continuation, key: decisionContinuationKey(id) },
      });
      return record ? this.commitDecision(record, now) : { ok: false, reason: 'invalid' };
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

  persist(now = Date.now()): Promise<void> {
    this.writes = this.writes.catch(() => {}).then(() => this.write(now));
    return this.writes;
  }

  private async write(now: number): Promise<void> {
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
    const content: Record<string, unknown> = { version: LEDGER_VERSION, jobs: [...this.jobs.values()] };
    for (const collection of [...COLLECTIONS, JobStore.DECISIONS]) {
      collection.prune(this, now, held);
      content[collection.file] = collection.save(this);
    }
    await mkdir(dirname(this.file), { recursive: true });
    const temp = this.file + '.' + process.pid + '.tmp';
    await writeFile(temp, JSON.stringify(content), { mode: 0o600 });
    await rename(temp, this.file);
  }
}

// The version of the ledger file this code writes and reads.
export const LEDGER_VERSION = 4;

// The steps from one version of the ledger file to the next: MIGRATIONS[n] turns a version n file into a version n + 1 file. A change to the
// file format bumps LEDGER_VERSION and adds its step here, with a test that loads a file of the old version (test/ledger-file.test.ts).
const MIGRATIONS: Record<number, (content: Json) => Json> = { 2: (content) => content, 3: (content) => content };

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
const CLONE_BREAKER_STATES: CloneBreakerState[] = ['closed', 'open', 'half_open'];
const notNegative = (value: unknown): value is number => number(value) && Number.isFinite(value) && value >= 0;
const nullable = (value: unknown, valid: (entry: unknown) => boolean): boolean => value === null || valid(value);
function isE2eRunning(value: unknown): value is E2eRunningRecord {
  return (
    isObject(value) &&
    string(value.version) &&
    string(value.repository) &&
    ['start', 'manual'].includes(value.trigger as string) &&
    notNegative(value.started) &&
    Number.isSafeInteger(value.firstTicket) &&
    (value.firstTicket as number) >= 1 &&
    string(value.defaultBranch) &&
    string(value.startTree) &&
    nullable(value.scenario, string)
  );
}
function isE2eInterrupted(value: unknown): value is E2eInterruptedRecord {
  return isE2eRunning(value) && notNegative((value as E2eInterruptedRecord).interrupted);
}
// A ledger without the breaker is a closed breaker; a broken one is left out so that the run starts closed instead of acting on junk.
function isCloneBreaker(value: unknown): value is CloneBreakerRecord {
  if (!isObject(value) || !CLONE_BREAKER_STATES.includes(value.state) || !notNegative(value.incident)) return false;
  if (
    !nullable(value.opened_at, notNegative) ||
    !nullable(value.retry_at, notNegative) ||
    typeof value.notified !== 'boolean'
  )
    return false;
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
      (failure: Json) =>
        isObject(failure) &&
        CLONE_FAILURE_CLASSES.includes(failure.class) &&
        string(failure.repository) &&
        notNegative(failure.at) &&
        string(failure.conversation),
    )
  );
}

// `control` is additive ledger metadata; keep the version and migrations unchanged.
const META: Collection = {
  file: 'meta',
  load(store, raw) {
    if (!isObject(raw)) return;
    if (string(raw.digest_sent)) store.meta.digest_sent = raw.digest_sent;
    if (isObject(raw.e2e)) {
      const e2e: E2eLedger = {};
      if (string(raw.e2e.version)) Object.assign(e2e, raw.e2e);
      if (raw.e2e.running !== undefined) {
        if (!isE2eRunning(raw.e2e.running)) throw Error('Invalid job store: meta.e2e.running is malformed');
        e2e.running = raw.e2e.running;
      }
      if (raw.e2e.interrupted !== undefined) {
        if (!isE2eInterrupted(raw.e2e.interrupted)) throw Error('Invalid job store: meta.e2e.interrupted is malformed');
        e2e.interrupted = raw.e2e.interrupted;
      }
      if (string(raw.e2e.version) || e2e.running || e2e.interrupted) store.meta.e2e = e2e;
    }
    if (isCloneBreaker(raw.clone_breaker)) store.meta.clone_breaker = raw.clone_breaker;
    if (isObject(raw.control)) {
      const control: Record<string, ControlRecord> = {};
      for (const [key, value] of Object.entries(raw.control)) {
        const validKey =
          key === 'global' ||
          (key.startsWith('repository:') &&
            /^[^/]+\/[^/]+$/.test(key.slice(11)) &&
            key.slice(11) === key.slice(11).toLowerCase()) ||
          (key.startsWith('route:') && key.length > 6);
        const validSince =
          isObject(value) &&
          string(value.since) &&
          Number.isFinite(Date.parse(value.since)) &&
          new Date(Date.parse(value.since)).toISOString() === value.since;
        if (
          validKey &&
          isObject(value) &&
          value.scope === key &&
          ['drain', 'pause', 'resume'].includes(value.action) &&
          validSince &&
          string(value.actor) &&
          string(value.reason)
        )
          control[key] = value as unknown as ControlRecord;
      }
      if (Object.keys(control).length) store.meta.control = control;
    }
  },
  prune() {},
  save: (store) => {
    const { control, ...meta } = store.meta;
    return control && Object.keys(control).length ? { ...meta, control } : meta;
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
      const record = sanitizeAttempt(entry);
      if (!record) return drop('attempts', String(index));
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

function scopeRequestRecord(key: string, value: unknown): ScopeRequestRecord | null {
  if (
    !string(key) ||
    key !== key.toLowerCase() ||
    /\s/.test(key) ||
    !/^[^\/#\\!:]+\/[^\/#\\!:]+#[1-9]\d*$/.test(key) ||
    !isObject(value) ||
    Array.isArray(value)
  )
    return null;
  const { jobId, paths, phase, plannerJobId, restartJobId } = value;
  const nonblank = (id: unknown): id is string => string(id) && Boolean(id.trim());
  if (
    !nonblank(jobId) ||
    !['pending', 'planning', 'extended', 'blocked'].includes(phase) ||
    (Object.hasOwn(value, 'plannerJobId') && !nonblank(plannerJobId)) ||
    (Object.hasOwn(value, 'restartJobId') && !nonblank(restartJobId)) ||
    !Array.isArray(paths) ||
    paths.length < 1 ||
    paths.length > 20 ||
    new Set(paths).size !== paths.length ||
    !Array.from(paths).every(scopeRequestPath)
  )
    return null;
  return {
    jobId,
    paths: [...paths],
    phase,
    ...(nonblank(plannerJobId) ? { plannerJobId } : {}),
    ...(nonblank(restartJobId) ? { restartJobId } : {}),
  };
}

// A scope hold outlives its jobs. Omit an empty optional collection to keep existing ledger files unchanged.
const SCOPE_REQUESTS: Collection = {
  file: 'scope_requests',
  load(store, raw, drop) {
    if (!isObject(raw) || Array.isArray(raw)) return;
    for (const [key, value] of Object.entries(raw)) {
      const record = scopeRequestRecord(key, value);
      if (record) store.scopeRequests.set(key, record);
      else drop('scope_requests', key);
    }
  },
  prune() {},
  save(store) {
    const entries = [...store.scopeRequests].flatMap(([key, value]) => {
      const record = scopeRequestRecord(key, value);
      return record ? [[key, record] as const] : [];
    });
    return entries.length ? Object.fromEntries(entries) : undefined;
  },
};

function riskRecordAtKey(store: JobStore, key: string, value: unknown): RiskRecord | null {
  const record = sanitizeRiskRecord(value);
  return record && key === store.reviewKey(record.repository, record.pullRequest) ? record : null;
}

function cappedRiskRecords(records: [string, RiskRecord][]): Map<string, RiskRecord> {
  return new Map(
    records
      .sort(([aKey, a], [bKey, b]) => b.assessedAt - a.assessedAt || (aKey < bKey ? -1 : aKey > bKey ? 1 : 0))
      .slice(0, RISK_RECORDS_MAX),
  );
}

// Risk snapshots are optional, explanatory data. Never load a row under any
// alias, and never write raw in-memory objects or report untrusted ledger keys.
const RISK_RECORDS: Collection = {
  file: 'risk_records',
  load(store, raw, drop) {
    if (!isObject(raw) || Array.isArray(raw)) return;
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
      if (record && record.assessedAt >= now - RISK_RECORDS_KEEP_MS) records.push([key, record]);
    }
    store.riskRecords = cappedRiskRecords(records);
  },
  save: (store) => (store.riskRecords.size ? Object.fromEntries(store.riskRecords) : undefined),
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
    (v) => isObject(v) && string(v.sha),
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
  RISK_RECORDS,
];
