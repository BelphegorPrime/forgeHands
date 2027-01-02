// The decision inbox (DECISION_INBOX=1). A final hand-back to a human is also recorded as a typed decision: the ticket's human may answer it
// with `/decision <id> <version> <retry|reject|defer> <reason>` on the issue, or the control API answers it. Only an answer of HUMAN_LOGIN on
// the forge (re-read by server event ID) or an authenticated control call can resolve one; the forge text of a comment is never obeyed.
// The decision is persisted before anything runs. A retry is queued only after its audit is confirmed on the forge, and only once.
import { createHash, randomBytes } from 'node:crypto';
import { metrics } from '../metrics.ts';
import type { DecisionRetryResult, JobLedger } from '../store/jobs.ts';
import type { DecisionActor, DecisionRecord, DecisionRequest } from '../types/decision.ts';
import type { Forge } from '../types/forge.ts';
import type { DirectConfig, ForgeEvent, Job, Logger } from '../types.ts';
import { agentBranch } from './bot.ts';
import type { HandbackKind } from './handback.ts';
import { ticketKeyOf } from './handover.ts';
import { decisionAuditInput } from './operator-audit.ts';
import { ACTIVE_STATUSES } from './run-states.ts';

export const DECISION_OPTIONS = ['retry', 'reject', 'defer'] as const;
export type DecisionChoice = (typeof DECISION_OPTIONS)[number];

/** A decision that nobody answers is kept for this long, then it expires. An expiry applies no option. */
export const DECISION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** The policy the server derives for a hand-back decision; a change of it makes an old decision stale. */
export const HANDBACK_POLICY = 'handback/1';
const HEAD = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const REASON_MAX = 500;
const COMMAND = /^\/decision (\S+) (\d+) (retry|reject|defer) (.+)$/;
const HOLD_LABEL = 'ai:hold';

/** A result of resolve: accepted (durable), duplicate (the same answer again), or a refusal with a machine-readable reason. */
export type ResolveOutcome =
  | { outcome: 'accepted' | 'duplicate'; record: DecisionRecord }
  | {
      outcome: 'conflict' | 'stale' | 'blocked' | 'expired' | 'invalid' | 'not_found' | 'unavailable';
      reason: string;
      record?: DecisionRecord;
    };

export interface ResolveInput {
  id: string;
  expectedVersion: number;
  option: string;
  reason: string;
}

export interface DecisionWorkflowDeps {
  config: Pick<DirectConfig, 'decisionInbox' | 'humanLogin' | 'blockedLabel'>;
  forge: Forge;
  jobs: Pick<
    JobLedger,
    | 'createDecision'
    | 'getDecision'
    | 'listDecisions'
    | 'updateDecision'
    | 'commitDecisionRetry'
    | 'list'
    | 'persist'
    | 'recordAudit'
  >;
  logger: Logger;
  now: () => number;
  /** A nonce for the audit marker; a test passes a fixed value. */
  nonce?: () => string;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const isWriting = (job: Job): boolean => ACTIVE_STATUSES.has(job.status);

/** The decision ID of one hand-back: stable for the same run and kind, so a replayed hand-back finds the same decision. */
export function handbackDecisionId(repository: string, number: number, job: Job, kind: HandbackKind): string {
  return 'hb_' + sha(['handback', repository, number, job.key, job.started ?? 0, kind].join('|')).slice(0, 24);
}

/** The audit marker that the forge comment of a control answer carries. It is a hash of the persisted nonce, never the nonce itself. */
export function auditMarker(nonce: string): string {
  return sha('forgehands-decision|' + nonce).slice(0, 32);
}

/**
 * The one formatter of the audit comment of a control answer: it is posted with this text and verified against this exact text. A comment
 * that only carries the marker, with other words, is not the audit.
 */
export function auditBody(record: DecisionRecord, nonce: string): string {
  return (
    'ForgeHands recorded decision ' +
    record.id +
    ' as `' +
    record.resolution?.option +
    '` by the control API (actor: control_token). Reason: ' +
    String(record.resolution?.reason ?? '').replace(/@/g, '@\u200b') +
    '\n<!-- forgehands-decision-audit:' +
    auditMarker(nonce) +
    ' -->'
  );
}

// Two answers that race for the same version: the one persisted first wins. The loser is a conflict when it names another option, a
// duplicate when it names the same one, and only a version that moved for another reason stays a plain stale refusal.
function versionRace(current: DecisionRecord | undefined, option: DecisionChoice): ResolveOutcome {
  if (current?.resolution) {
    if (current.resolution.option === option) return { outcome: 'duplicate', record: current };
    return { outcome: 'conflict', reason: 'closed', record: current };
  }
  return { outcome: 'stale', reason: 'version', record: current };
}

// The hand-back kind a decision's reason names; any other reason names none, so the decision is not retried.
function handbackKindOf(reason: string): HandbackKind | null {
  switch (reason) {
    case 'handback:blocker':
      return 'blocker';
    case 'handback:pushed_nothing':
      return 'pushed_nothing';
    default:
      return null;
  }
}

function validInput(input: ResolveInput): string | null {
  if (typeof input.id !== 'string' || input.id.length < 1 || input.id.length > 200) return 'id';
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) return 'expectedVersion';
  if (!(DECISION_OPTIONS as readonly string[]).includes(input.option)) return 'option';
  if (typeof input.reason !== 'string') return 'reason';
  const reason = input.reason.trim();
  if (reason.length < 1 || reason.length > REASON_MAX) return 'reason';
  if (/[\u0000-\u001f\u007f]/.test(reason)) return 'reason';
  return null;
}

// The decision is overdue when it is still open and its deadline has come: an answer then expires it and applies no option.
function overdue(record: DecisionRecord, now: number): boolean {
  return (record.status === 'pending' || record.status === 'deferred') && Date.parse(record.expiresAt) <= now;
}

export class DecisionWorkflow {
  private readonly deps: DecisionWorkflowDeps;
  private readonly busy = new Set<string>();
  // The tail of the work queued for each decision ID. It never rejects, so one failed task does not block the next one.
  private readonly queues = new Map<string, Promise<void>>();

  constructor(deps: DecisionWorkflowDeps) {
    this.deps = deps;
  }

  get enabled(): boolean {
    return this.deps.config.decisionInbox;
  }

  /**
   * Records the hand-back of an issue run as a retry decision. Only an issue run whose branch has a head sha gets one: without it the
   * decision could not be checked later, so the hand-back stays a plain read-only human hand-over. Returns the decision, or null.
   */
  async openHandback(job: Job, kind: HandbackKind): Promise<DecisionRecord | null> {
    if (!this.enabled || job.event.pull_request || job.event.bot) return null;
    const repository = job.event.repository.full_name;
    const number = job.event.issue.number;
    let head: string | null;
    try {
      head = await this.deps.forge.branchTip(repository, agentBranch(number));
    } catch (error) {
      this.deps.logger.error(
        repository + '#' + number + ': no decision, the branch head is unknown:',
        (error as Error).message,
      );
      return null;
    }
    if (!head || !HEAD.test(head)) return null;
    const now = this.deps.now();
    const id = handbackDecisionId(repository, number, job, kind);
    const request: DecisionRequest = {
      id,
      kind: 'retry_handback',
      repository,
      issue: number,
      branch: agentBranch(number),
      head,
      evidence: [{ type: 'run', id: job.key, sha: head }],
      scope: 'issue:' + repository + '#' + number,
      options: [
        {
          id: 'retry',
          label: 'Retry',
          consequence: 'The ticket goes back to its route once more, as a fresh run on the branch head.',
        },
        {
          id: 'reject',
          label: 'Reject',
          consequence: 'Nothing runs. The ticket stays with the human.',
        },
        {
          id: 'defer',
          label: 'Defer',
          consequence:
            'Nothing changes and the ticket stays with the human. An unanswered decision expires after seven days and applies no option.',
        },
      ],
      recommended: 'defer',
      risk: 'medium',
      policyVersion: HANDBACK_POLICY,
      reason: 'handback:' + kind,
      provenance: 'run:' + job.key,
      createdAt: iso(now),
      expiresAt: iso(now + DECISION_WINDOW_MS),
    };
    const result = await this.deps.jobs.createDecision(request, now);
    if (result.ok) {
      metrics.inc('forgehands_decisions_total', { event: 'opened' });
      return result.record;
    }
    // The same hand-back twice: the decision of the first is the one that counts.
    return result.reason === 'exists' ? (result.current ?? null) : null;
  }

  /**
   * Resolves a decision. The option is checked against the record's current version; a repeated answer is a duplicate, a different answer
   * to a closed decision is a conflict. A retry is checked against the live forge before it is accepted.
   */
  async resolve(input: ResolveInput, actor: DecisionActor): Promise<ResolveOutcome> {
    if (!this.enabled) return { outcome: 'not_found', reason: 'disabled' };
    const bad = validInput(input);
    if (bad) return { outcome: 'invalid', reason: bad };
    return this.serialize(input.id, () => this.resolveSerialized(input, actor));
  }

  // One answer of a decision at a time: the state is read inside the queue, so a waiting answer sees what the answer before it persisted.
  private async resolveSerialized(input: ResolveInput, actor: DecisionActor): Promise<ResolveOutcome> {
    const option = input.option as DecisionChoice;
    const reason = input.reason.trim();
    let current = this.deps.jobs.getDecision(input.id);
    if (!current) return { outcome: 'not_found', reason: 'unknown' };
    const early = await this.refuseOrExpire(current, input.expectedVersion, option);
    if (early) return early;
    if (option === 'retry') {
      // The ledger check comes first and costs no forge call: a retry is only for the failed hand-back it was recorded for.
      const blocker = this.sourceBlocker(current, this.findJob(current)) ?? (await this.retryBlocker(current));
      // The forge reads above are awaits: the clock and the record may have moved, so both are read again before anything is written.
      current = this.deps.jobs.getDecision(input.id);
      if (!current) return { outcome: 'not_found', reason: 'unknown' };
      const again = await this.refuseOrExpire(current, input.expectedVersion, option);
      if (again) return again;
      if (blocker) return { outcome: 'blocked', reason: blocker, record: current };
      // The forge reads above were awaited, so the source and the window are read again here, with no await before the write below.
      // A job replaced or a deadline passed during those reads refuses the answer, and nothing is written.
      const late = this.sourceBlocker(current, this.findJob(current)) ?? this.evidenceBlocker(current);
      if (late) return { outcome: 'blocked', reason: late, record: current };
      if (this.windowClosed(current, this.deps.now())) {
        await this.expire(current);
        return { outcome: 'expired', reason: 'expired', record: this.deps.jobs.getDecision(input.id)! };
      }
    }
    const now = this.deps.now();
    const status = option === 'retry' ? 'resolved' : option === 'reject' ? 'rejected' : 'deferred';
    const nonce = actor.type === 'control_token' ? (this.deps.nonce?.() ?? randomBytes(16).toString('hex')) : undefined;
    const resolvedAt = iso(now);
    const result = await this.deps.jobs.updateDecision(
      current.id,
      current.version,
      {
        status,
        resolution: {
          option,
          reason,
          actor,
          resolvedAt,
          ...(nonce !== undefined && { audit: nonce }),
        },
        continuation: { state: option === 'retry' ? 'claimed' : 'none', updatedAt: resolvedAt },
      },
      now,
    );
    if (!result.ok) {
      if (result.reason === 'stale_version') return versionRace(result.current, option);
      return { outcome: 'unavailable', reason: 'not_persisted' };
    }
    metrics.inc('forgehands_decisions_total', { event: option });
    const record = result.record;
    await this.audit(decisionAuditInput(record, option, now));
    // The audit comment of a control answer is written after it is persisted; a failed write is retried by reconcile.
    if (nonce !== undefined) await this.auditComment(record, nonce);
    // Runs inside the queue of this ID, so it never waits for the queue itself (reconcile waits behind it).
    if (option === 'retry') await this.continueRetry(record.id);
    return { outcome: 'accepted', record: this.deps.jobs.getDecision(record.id) ?? record };
  }

  /**
   * The checks an answer makes against the record as it is now: an overdue decision expires, a repeated answer is a duplicate, a closed
   * one or an answer that competes with a deferral a conflict, and any other version mismatch is stale. Null when the answer may go on.
   */
  private async refuseOrExpire(
    record: DecisionRecord,
    expectedVersion: number,
    option: DecisionChoice,
  ): Promise<ResolveOutcome | null> {
    if (overdue(record, this.deps.now())) {
      await this.expire(record);
      return { outcome: 'expired', reason: 'expired', record: this.deps.jobs.getDecision(record.id) ?? record };
    }
    // A repeated answer (a second webhook or request) is the same answer, whatever version it names now.
    if (record.resolution && record.resolution.option === option) return { outcome: 'duplicate', record };
    if (record.status !== 'pending' && record.status !== 'deferred')
      return { outcome: 'conflict', reason: 'closed', record };
    // A deferral is still open, but an answer that another option built on the version before it is a conflict, not a stale version.
    if (record.resolution && expectedVersion < record.version) return { outcome: 'conflict', reason: 'closed', record };
    if (record.version !== expectedVersion) return { outcome: 'stale', reason: 'version', record };
    return null;
  }

  /** Expiry is applied by the tick: an unanswered decision is expired, and no option is taken. */
  async reconcile(): Promise<void> {
    if (!this.enabled) return;
    for (const record of this.deps.jobs.listDecisions()) {
      await this.serialize(record.id, () => this.reconcileOne(record.id));
    }
  }

  // Reads the record inside the queue of its ID, so a stored answer or expiry from a concurrent request is seen before acting on it.
  private async reconcileOne(id: string): Promise<void> {
    const record = this.deps.jobs.getDecision(id);
    if (!record) return;
    if (overdue(record, this.deps.now())) await this.expire(record);
    else if (record.status === 'resolved' && record.continuation.state === 'claimed') await this.continueRetry(id);
  }

  // Runs the task after the previous one for the same ID has settled, and never after a rejected one. Other IDs have their own chain.
  private serialize<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(id) ?? Promise.resolve();
    const run = previous.then(task);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(id, settled);
    void settled.then(() => {
      if (this.queues.get(id) === settled) this.queues.delete(id);
    });
    return run;
  }

  /**
   * A comment of the forge: `/decision` answers a typed decision of the issue. Returns a status for the webhook answer, or null when the
   * issue has no typed decision and the comment goes to the legacy comment restart as before.
   */
  async onNativeComment(event: ForgeEvent): Promise<string | null> {
    if (!this.enabled || !event.comment) return null;
    const repository = event.repository.full_name;
    const number = event.issue.number;
    const typed = this.deps.jobs
      .listDecisions()
      .filter((record) => record.repository === repository && record.issue === number);
    // An issue without a typed decision keeps the legacy comment restart.
    if (!typed.length) return null;
    const human = this.deps.config.humanLogin?.toLowerCase();
    const login = String(event.comment.login || '').toLowerCase();
    if (!human || login !== human) return 'decision_not_the_human';
    // Without a known agent identity the author cannot be told from ForgeHands: fail closed.
    let agent: string | null = null;
    try {
      agent = (await this.deps.forge.agentLogin?.()) ?? null;
    } catch {
      agent = null;
    }
    if (!agent) return 'decision_unverified';
    if (agent === login) return 'decision_not_the_human';
    // The comment is read again from the forge by its ID: the webhook payload is not trusted for the text or the author.
    let comments: { id?: number; body: string; user?: { login?: string } }[];
    try {
      comments = await this.deps.forge.listComments(repository, number, 100);
    } catch (error) {
      this.deps.logger.error(
        repository + '#' + number + ': could not re-read a comment for a decision:',
        (error as Error).message,
      );
      return 'decision_unverified';
    }
    const found = comments.find((entry) => String(entry.id) === String(event.comment!.id));
    if (!found || String(found.user?.login || '').toLowerCase() !== human) return 'decision_not_the_human';
    // Any other comment of the operator leaves the typed hand-back alone: it neither restarts the legacy run nor answers the decision.
    const match = COMMAND.exec(String(found.body ?? '').trim());
    if (!match || match[4].includes('@') || match[4].includes('\n')) return 'decision_waiting';
    const [, id, version, option, reason] = match;
    if (!typed.some((record) => record.id === id)) return 'decision_unknown';
    const result = await this.resolve(
      { id, expectedVersion: Number(version), option, reason },
      { type: 'forge_human', login: human },
    );
    if ('reason' in result) return 'decision_' + result.reason;
    return 'decision_' + result.outcome;
  }

  /**
   * The checks a queued retry must pass just before the scheduler starts it, so a hold, a moved head or a closed issue that came after the
   * queue write stops the run. A job without a decision ID is an ordinary run and is not checked here. Returns the refusal, or null.
   */
  async retryStartBlocker(job: Job): Promise<string | null> {
    if (!job.decision_id) return null;
    const record = this.deps.jobs.getDecision(job.decision_id);
    if (
      !record ||
      record.status !== 'resolved' ||
      record.resolution?.option !== 'retry' ||
      record.continuation.state !== 'resumed' ||
      record.continuation.jobId !== job.key
    )
      return 'decision_not_resumed';
    const source = this.startSourceBlocker(record, job) ?? this.evidenceBlocker(record);
    if (source) return source;
    return this.startForgeBlocker(record, job);
  }

  // The queued job is the one the queue write named: same key, same issue, and the decision ID that the write stored on it. The
  // failed-hand-back check of sourceBlocker does not apply here, since the queue write already cleared that state.
  private startSourceBlocker(record: DecisionRecord, job: Job): string | null {
    const run = (record.evidence ?? []).find((ref) => ref.type === 'run');
    if (!run || run.id !== job.key) return 'evidence_mismatch';
    const event = job.event;
    if (event.pull_request || event.bot) return 'evidence_mismatch';
    if (event.repository.full_name !== record.repository || event.issue.number !== record.issue)
      return 'evidence_mismatch';
    return null;
  }

  // The live forge at the start: the head, an open issue and no hold, as for an answer. A block of the issue is exempt only when it is the
  // very block that the hand-back of this run put on; any other block refuses. Unreadable inputs fail closed.
  private async startForgeBlocker(record: DecisionRecord, job: Job): Promise<string | null> {
    const blocker = await this.retryBlocker(record);
    if (blocker) return blocker;
    try {
      const issue = await this.deps.forge.getIssue(record.repository, record.issue);
      const names = (Array.isArray(issue?.labels) ? issue.labels : []).map((label) => label?.name);
      if (!names.includes(this.deps.config.blockedLabel)) return null;
      const own = job.handback_block;
      // A later hand-over of the ticket finds the label already on, so the forge records no new label event; the ledger knows about it.
      if (!own || this.lastHandover(job) !== own.at) return 'blocked';
      const events = await this.deps.forge.labelEvents?.(record.repository, record.issue, 'issue');
      if (!events) return 'forge_unavailable';
      const latest = events.filter((entry) => entry.label === this.deps.config.blockedLabel).at(-1);
      return latest?.action === 'add' && latest.id === own.id ? null : 'blocked';
    } catch {
      return 'forge_unavailable';
    }
  }

  // When the ticket of the job was last handed to a human (handover.ts keeps it on the ticket's newest job); 0 when it never was.
  private lastHandover(job: Job): number {
    const prefix = ticketKeyOf(job.event) + ':';
    const ticket = this.deps.jobs.list().filter((entry) => entry.key.startsWith(prefix));
    return Math.max(0, ...ticket.map((entry) => entry.blocked_at ?? 0));
  }

  /** The newest label event of the issue, read before the hand-over puts its block on. Null when the forge cannot say. */
  async blockWatermark(job: Job): Promise<number | null> {
    try {
      const events = await this.deps.forge.labelEvents?.(
        job.event.repository.full_name,
        job.event.issue.number,
        'issue',
      );
      return events ? (events.at(-1)?.id ?? 0) : null;
    } catch {
      return null;
    }
  }

  /**
   * The block that the hand-over after this watermark put on the issue. Undefined unless the forge shows exactly one change of the blocked
   * label since then, an add by ForgeHands itself: a label that was already on, or that somebody else touched, is not this hand-back's.
   */
  async originatingBlock(job: Job, watermark: number): Promise<Job['handback_block']> {
    const { forge, config, logger } = this.deps;
    const repository = job.event.repository.full_name;
    const number = job.event.issue.number;
    try {
      const agent = (await forge.agentLogin?.()) ?? null;
      const events = (await forge.labelEvents?.(repository, number, 'issue')) ?? [];
      const since = events.filter((entry) => entry.id > watermark && entry.label === config.blockedLabel);
      const [block] = since;
      if (!agent || since.length !== 1 || block.action !== 'add' || block.actor !== agent) return undefined;
      return { id: block.id, at: this.lastHandover(job) };
    } catch (error) {
      logger.error(
        repository + '#' + number + ': the block of the hand-back is not recorded:',
        (error as Error).message,
      );
      return undefined;
    }
  }

  /** Text that tells the human how to answer, for the hand-over comment (the id and version are ours, not the forge's). */
  answerHint(record: DecisionRecord): string {
    return (
      'Decision ' +
      record.id +
      ' (version ' +
      record.version +
      '): answer on this issue as ' +
      (this.deps.config.humanLogin ?? 'the operator') +
      ' with `/decision ' +
      record.id +
      ' ' +
      record.version +
      ' <retry|reject|defer> <reason>`. Retry starts one fresh run; defer is the default and changes nothing.'
    );
  }

  // An unanswered pending or deferred decision whose window has ended at this time reads as expired: it takes no option.
  private windowClosed(record: DecisionRecord, at: number): boolean {
    return (record.status === 'pending' || record.status === 'deferred') && Date.parse(record.expiresAt) <= at;
  }

  private async expire(record: DecisionRecord): Promise<void> {
    const result = await this.deps.jobs.updateDecision(
      record.id,
      record.version,
      { status: 'expired' },
      this.deps.now(),
    );
    if (result.ok) {
      metrics.inc('forgehands_decisions_total', { event: 'expired' });
      await this.audit(decisionAuditInput(record, 'expired', this.deps.now()));
    }
  }

  // The audit of a transition: best effort, so a failing audit write never changes the decision. It is persisted at once, with its state.
  private async audit(input: ReturnType<typeof decisionAuditInput>): Promise<void> {
    try {
      this.deps.jobs.recordAudit(input);
      await this.deps.jobs.persist(this.deps.now());
    } catch (error) {
      this.deps.logger.error('audit record of a decision failed:', (error as Error).message);
    }
  }

  // The checks a retry needs right before it is accepted and again before it is queued: the recorded evidence first, then the head of the
  // branch, an open issue and no hold on the forge.
  private async retryBlocker(record: DecisionRecord): Promise<string | null> {
    const evidence = this.evidenceBlocker(record);
    if (evidence) return evidence;
    const repository = record.repository;
    try {
      const head = await this.deps.forge.branchTip(repository, record.branch);
      if (head !== record.head) return 'head_changed';
      const issue = await this.deps.forge.getIssue(repository, record.issue);
      if (!issue || issue.state !== 'open' || issue.pull_request) return 'issue_not_open';
      const names = (Array.isArray(issue.labels) ? issue.labels : []).map((label) => label?.name);
      if (names.includes(HOLD_LABEL)) return 'held';
    } catch {
      return 'forge_unavailable';
    }
    return null;
  }

  // A decision written under another hand-back policy, or whose run reference does not name the run and head it was written for, is not
  // retried. Only the record is read here, so the refusal costs no forge call and needs no network.
  private evidenceBlocker(record: DecisionRecord): string | null {
    if (record.policyVersion !== HANDBACK_POLICY) return 'policy_changed';
    const run = (record.evidence ?? []).find((ref) => ref.type === 'run');
    if (!run) return 'evidence_missing';
    if (run.sha !== record.head) return 'evidence_mismatch';
    if (record.provenance !== 'run:' + run.id) return 'evidence_mismatch';
    return null;
  }

  // The ledger job named by the decision's run reference, read once by the caller; the same key may belong to a replacement, which the
  // checks of sourceBlocker refuse.
  private findJob(record: DecisionRecord): Job | undefined {
    const run = (record.evidence ?? []).find((ref) => ref.type === 'run');
    return run ? this.deps.jobs.list().find((entry) => entry.key === run.id) : undefined;
  }

  // A fresh retry needs the ledger job the decision was written for: the same issue run, still the failed hand-back of its kind, and the
  // decision ID that this run and its generation (its start) give. A replacement with the same key does not pass, and no forge call is made.
  private sourceBlocker(record: DecisionRecord, job: Job | undefined): string | null {
    const run = (record.evidence ?? []).find((ref) => ref.type === 'run');
    if (!run) return 'evidence_missing';
    if (!job || job.key !== run.id) return 'evidence_missing';
    const event = job.event;
    if (event.pull_request || event.bot) return 'evidence_mismatch';
    if (event.repository.full_name !== record.repository || event.issue.number !== record.issue)
      return 'evidence_mismatch';
    if (job.status !== 'failed' || job.result !== 'handback') return 'evidence_mismatch';
    const kind = handbackKindOf(record.reason);
    if (!kind) return 'evidence_mismatch';
    if (handbackDecisionId(record.repository, record.issue, job, kind) !== record.id) return 'evidence_mismatch';
    return null;
  }

  // The audit comment of a control answer: the option, the reason and a fixed actor name, and the marker. Its failure keeps the retry
  // unconfirmed, which reconcile retries, and never reaches the caller as a failed answer.
  private async auditComment(record: DecisionRecord, nonce: string): Promise<boolean> {
    try {
      await this.deps.forge.addComment(record.repository, record.issue, auditBody(record, nonce), 'issue');
      return true;
    } catch (error) {
      this.deps.logger.error(
        record.repository + '#' + record.issue + ': the audit comment of ' + record.id + ' failed:',
        (error as Error).message,
      );
      return false;
    }
  }

  // Confirms the audit (for a control answer), then queues the retry once: the job of the hand-back goes back into the queue and the
  // continuation records that it did, in one ledger write. A restart in between is repaired here, since the claim is on the ledger.
  private async continueRetry(id: string): Promise<void> {
    if (this.busy.has(id)) return;
    this.busy.add(id);
    try {
      const record = this.deps.jobs.getDecision(id);
      if (!record || record.status !== 'resolved' || record.continuation.state !== 'claimed') return;
      // A control answer is confirmed by its audit comment on the forge; until then nothing is queued (fail closed).
      if (record.resolution?.actor.type === 'control_token') {
        const nonce = record.resolution.audit;
        if (!nonce) return;
        if (!(await this.auditConfirmed(record, nonce))) {
          const posted = await this.auditComment(record, nonce);
          if (!posted || !(await this.auditConfirmed(record, nonce))) return;
        }
      }
      const blocker = await this.retryBlocker(record);
      if (blocker) {
        this.deps.logger.error(record.repository + '#' + record.issue + ': the retry of ' + id + ' waits: ' + blocker);
        return;
      }
      // The job is read after the last forge await. Only the decision ID that the queue write stored on it acknowledges the claim: a
      // queued or running job with the same key but no such marker is another run, so it is neither acknowledged nor touched.
      const job = this.findJob(record);
      if (!job) return this.setContinuation(id, { state: 'failed' });
      if (job.decision_id === record.id) return this.setContinuation(id, { state: 'resumed', jobId: job.key });
      if (isWriting(job) || job.status === 'queued') return this.setContinuation(id, { state: 'failed' });
      // The source is validated on this read; a replacement that reuses the key carries another decision ID and fails here.
      if (this.sourceBlocker(record, job)) return this.setContinuation(id, { state: 'failed' });
      // A failed write is logged and changes nothing; the claim stays on the ledger, and the next reconcile tries the same commit again.
      let committed: DecisionRetryResult;
      try {
        committed = await this.deps.jobs.commitDecisionRetry(
          id,
          record.version,
          { key: job.key, started: job.started },
          this.deps.now(),
        );
      } catch (error) {
        this.deps.logger.error(
          record.repository + '#' + record.issue + ': the retry of ' + id + ' was not queued:',
          (error as Error).message,
        );
        return;
      }
      if (!committed.ok) {
        if (committed.reason === 'source_changed') return this.setContinuation(id, { state: 'failed' });
        this.deps.logger.error(
          record.repository + '#' + record.issue + ': the retry of ' + id + ' waits: ' + committed.reason,
        );
        return;
      }
      metrics.inc('forgehands_decisions_total', { event: 'resumed' });
    } finally {
      this.busy.delete(id);
    }
  }

  // The audit is confirmed by a comment of ForgeHands' own login whose text is exactly the formatted audit, not one that merely has the marker.
  private async auditConfirmed(record: DecisionRecord, nonce: string): Promise<boolean> {
    const expected = auditBody(record, nonce).trim();
    try {
      const agent = (await this.deps.forge.agentLogin?.()) ?? null;
      if (!agent) return false;
      const comments = await this.deps.forge.listComments(record.repository, record.issue, 100);
      return comments.some(
        (entry) =>
          String(entry.body ?? '').trim() === expected && String(entry.user?.login || '').toLowerCase() === agent,
      );
    } catch {
      return false;
    }
  }

  private async setContinuation(
    id: string,
    continuation: { state: 'resumed' | 'failed'; jobId?: string },
  ): Promise<void> {
    const current = this.deps.jobs.getDecision(id);
    if (!current) return;
    await this.deps.jobs.updateDecision(
      id,
      current.version,
      { continuation: { ...continuation, updatedAt: iso(this.deps.now()) } },
      this.deps.now(),
    );
  }
}
