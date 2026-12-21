import { isDry } from '../dry.ts';
import { metrics } from '../metrics.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { Forge } from '../types/forge.ts';
import type { DirectConfig, ForgeEvent, Job, Logger, ScopeRequestRecord } from '../types.ts';
import { agentBranch, pullBranch } from '../utils/bot-rules.ts';
import { ambiguousRun, commentsOf, commentTime, loginOf } from './scope-handback.ts';
import { extendScopeFiles } from './scope-request.ts';

export type ScopeForge = Pick<Forge, 'getIssue' | 'getPull' | 'updateIssueBody' | 'listDiscussionPage'>;

export interface ScopeRoutingHost {
  readonly config: DirectConfig;
  readonly forge: ScopeForge;
  readonly jobs: JobLedger;
  readonly logger: Logger;
  readonly now: () => number;
  isPlannerLabel(label: string): boolean;
  markForHuman(event: ForgeEvent, text: string, reason: string): Promise<void>;
}

const HANDOFF_TEXT = 'ForgeHands: a worker requested a change to the ticket file scope. Please review the request.';
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const DECISION_LINE = /^\s*Scope decision: (.+)$/;

/** A scope approval job is the one internal run that decides on a request; its run has no planner outcome, fallback or delivery check. */
export function isScopeApprovalJob(job: Job): boolean {
  return job.event.scopeApproval !== undefined;
}

// The key depends only on the ticket and the request's original job ID, never on a label event: a repeated reconcile finds the same job again.
function scopeKey(ticket: string, requestJobId: string): string {
  return ticket + ':scope-approval:' + requestJobId;
}

// The restart is keyed by the same request, but not by the approval run: it is a normal run of the ticket, found again after a restart.
function restartKey(ticket: string, requestJobId: string): string {
  return ticket + ':scope-restart:' + requestJobId;
}

// Built like the planner's own split event (see run-watcher.ts), not copied from the worker run: the worker's pull request, head and
// branch are left out, so the decision run can neither read nor update them. The ticket's number, labels and repository are kept.
function approvalEvent(original: ForgeEvent, label: string, record: ScopeRequestRecord): ForgeEvent {
  return {
    source: original.source,
    type: 'issues.labeled',
    repository: original.repository,
    sender: { login: null },
    label,
    issue: { ...original.issue, labels: [...original.issue.labels] },
    scopeApproval: { requestJobId: record.jobId, paths: [...record.paths] },
  };
}

type Verdict = { outcome: 'approve' } | { outcome: 'reject' | 'unrecoverable'; reason: string };
type Decision = { requestJobId: string; decision: 'approve' | 'reject'; paths: string[] };
type FreshTicket =
  { ok: true; title: string; body: string; comments: number; labels: string[] } | { ok: false; reason: string };

// The decision line of a run is one standalone JSON object after the prefix; anything else is not a decision this ticket can use.
function parseDecision(line: string): Decision | null {
  const match = DECISION_LINE.exec(line);
  if (!match) return null;
  let value: unknown;
  try {
    value = JSON.parse(match[1]);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { requestJobId, decision, paths } = value as Record<string, unknown>;
  if (typeof requestJobId !== 'string') return null;
  if (decision !== 'approve' && decision !== 'reject') return null;
  if (!Array.isArray(paths) || !paths.every((path) => typeof path === 'string')) return null;
  return { requestJobId, decision, paths };
}

// Turns each pending scope request into one dedicated planner-style run (a scope approval), once. When that run has ended, its decision
// is read: only a fresh, explicit line from the original worker's verified login, for the exact requested paths, extends the ticket's Files
// section and restarts the worker. Everything else is handed to a human. The planner never edits the scope itself.
// Each state change is persisted before the next step, so a restart finds the queued job again.
export class ScopeRouting {
  private readonly host: ScopeRoutingHost;

  constructor(host: ScopeRoutingHost) {
    this.host = host;
  }

  async reconcileScopeRequests(): Promise<void> {
    const { jobs } = this.host;
    for (const [ticket, record] of [...jobs.scopeRequests]) {
      // A failed write or read leaves this request as it was and the others still get their pass.
      try {
        if (record.phase === 'pending') await this.queue(ticket, record);
        else if (record.phase === 'planning') await this.decide(ticket, record);
        else if (record.phase === 'extended') await this.restart(ticket, record);
      } catch (error) {
        this.host.logger.error('could not reconcile the scope request of ' + ticket + ':', (error as Error).message);
      }
    }
  }

  // The queued or finished approval job of this request, found by its stable key. A request whose job was pruned has none.
  private jobFor(ticket: string, record: ScopeRequestRecord): Job | undefined {
    const key = scopeKey(ticket, record.jobId);
    return this.host.jobs.list().find((job) => job.key === key);
  }

  private originalOf(record: ScopeRequestRecord): Job | undefined {
    return this.host.jobs.list().find((job) => job.id === record.jobId);
  }

  private async adoptPlannerJob(ticket: string, record: ScopeRequestRecord): Promise<void> {
    if (record.plannerJobId && this.host.jobs.list().some((job) => job.id === record.plannerJobId)) return;
    const job = this.jobFor(ticket, record);
    if (!job || job.id === record.plannerJobId) return;
    await this.commit(ticket, record, { ...record, plannerJobId: job.id });
  }

  // A planning request waits while its approval run is queued or running; a finished run is read once for its decision.
  private async decide(ticket: string, planning: ScopeRequestRecord): Promise<void> {
    await this.adoptPlannerJob(ticket, planning);
    const record = this.host.jobs.scopeRequests.get(ticket);
    if (!record || record.phase !== 'planning') return;
    const job = this.host.jobs.list().find((candidate) => candidate.id === record.plannerJobId);
    if (!job) {
      await this.block(ticket, record, this.originalOf(record)?.event, 'the approval run is gone');
      return;
    }
    if (job.status === 'waiting' || job.status === 'queued' || job.status === 'running' || job.status === 'dry') return;
    const original = this.originalOf(record);
    if (job.status !== 'done' && job.status !== 'failed') {
      await this.block(ticket, record, job.event, 'the approval run ended as ' + job.status);
      return;
    }
    if (!original) {
      await this.block(ticket, record, job.event, 'the original run is gone');
      return;
    }
    const verdict = await this.readVerdict(record, job, original);
    if (verdict.outcome !== 'approve') {
      await this.block(ticket, record, job.event, verdict.reason);
      return;
    }
    await this.approve(ticket, record, job, original);
  }

  // Reads the approval run's decision. A read that throws leaves the request for the next pass; anything that cannot be attributed
  // or is not the exact request is a hand-over, never an approval.
  private async readVerdict(record: ScopeRequestRecord, job: Job, original: Job): Promise<Verdict> {
    const { forge, jobs, now } = this.host;
    const repository = job.event.repository.full_name;
    const number = job.event.issue.number;
    const approver = loginOf(original.scope_launch?.login);
    if (!approver) return { outcome: 'unrecoverable', reason: 'the original run has no verified login' };
    const { started, finished } = job;
    if (typeof started !== 'number' || typeof finished !== 'number' || started > finished) {
      return { outcome: 'unrecoverable', reason: 'the approval run has no time window' };
    }
    const comments = await commentsOf(forge, repository, number, 'issue');
    if (!comments) return { outcome: 'unrecoverable', reason: 'the ticket discussion could not be read completely' };
    // A run that overlaps the approval run with an unknown or the same author could have written the same line.
    const window = { start: started, end: finished };
    if (ambiguousRun(jobs, job, { issue: { number }, pull: null }, approver, window, now())) {
      return { outcome: 'unrecoverable', reason: 'an overlapping run could have written the decision' };
    }
    const decisions: Decision[] = [];
    for (const comment of comments) {
      if (!comment || typeof comment.body !== 'string') {
        return { outcome: 'unrecoverable', reason: 'a comment of the ticket is unreadable' };
      }
      const lines = comment.body.split(/\r?\n/).filter((line) => DECISION_LINE.test(line));
      if (!lines.length) continue;
      const author = loginOf(comment.user?.login);
      if (!author) return { outcome: 'unrecoverable', reason: 'a decision line has no verified author' };
      // A line of another login is not this run's decision; it is never approval.
      if (author !== approver) continue;
      const at = commentTime(comment.created_at);
      if (!Number.isFinite(at)) return { outcome: 'unrecoverable', reason: 'a decision has no readable time' };
      if (at < started || at > finished) continue;
      const edited = (comment as { updated_at?: unknown }).updated_at;
      if (edited !== undefined && edited !== comment.created_at) {
        return { outcome: 'unrecoverable', reason: 'a decision was edited after it was written' };
      }
      if (lines.length > 1) return { outcome: 'unrecoverable', reason: 'a comment holds more than one decision' };
      const decision = parseDecision(lines[0]);
      if (!decision) return { outcome: 'unrecoverable', reason: 'a decision line is malformed' };
      // A decision for another request of this ticket is stale for this one.
      if (decision.requestJobId !== record.jobId) continue;
      decisions.push(decision);
    }
    if (decisions.length === 0) return { outcome: 'unrecoverable', reason: 'the approval run wrote no decision' };
    if (decisions.length > 1)
      return { outcome: 'unrecoverable', reason: 'the approval run wrote conflicting decisions' };
    const [decision] = decisions;
    if (decision.decision === 'reject') return { outcome: 'reject', reason: 'the approval run rejected the request' };
    const exact =
      new Set(decision.paths).size === decision.paths.length &&
      decision.paths.length === record.paths.length &&
      record.paths.every((path) => decision.paths.includes(path));
    if (!exact) return { outcome: 'unrecoverable', reason: 'the approved paths are not the requested paths' };
    return { outcome: 'approve' };
  }

  // Reads the ticket fresh: an open issue that still carries its route label, and the worker's pull request while it is open, unmerged and on
  // the ticket's branch. A read that throws is retried by the next pass; a ticket that changed is a hand-over.
  private async readTicket(repository: string, original: Job): Promise<FreshTicket> {
    const { forge } = this.host;
    const number = original.event.issue.number;
    const issue = await forge.getIssue(repository, number);
    if (issue?.number !== number || issue.state !== 'open' || issue.pull_request) {
      return { ok: false, reason: 'the ticket is not an open issue' };
    }
    const labels = (issue.labels ?? [])
      .map((label) => label?.name)
      .filter((name): name is string => typeof name === 'string');
    if (!original.event.pull_request && !labels.includes(original.label)) {
      return { ok: false, reason: 'the ticket no longer has its route label' };
    }
    if (typeof issue.body !== 'string') throw new Error('the ticket body could not be read');
    const ref = original.event.pull_request;
    if (ref) {
      const pull = await forge.getPull(repository, ref.number);
      if (
        pull?.number !== ref.number ||
        pull.state !== 'open' ||
        pull.merged !== false ||
        pullBranch(pull) !== agentBranch(number)
      ) {
        return { ok: false, reason: 'the pull request is closed, merged or not on the ticket branch' };
      }
      if (!SHA.test(pull.head?.sha ?? '')) throw new Error('the pull request head could not be read');
    }
    return {
      ok: true,
      title: issue.title ?? original.event.issue.title,
      body: issue.body,
      comments: issue.comments ?? original.event.issue.comments,
      labels,
    };
  }

  // A verified approval changes only the Files section, once: the body is read again before a write, so a repeated pass or a crash after the
  // write finds the section already extended and writes nothing. A dry run changes nothing and restarts nothing.
  private async approve(ticket: string, record: ScopeRequestRecord, job: Job, original: Job): Promise<void> {
    const { config, forge, logger } = this.host;
    const repository = job.event.repository.full_name;
    if (isDry(config, repository)) {
      logger.error('DRY RUN, scope approval not applied: ' + ticket);
      return;
    }
    const fresh = await this.readTicket(repository, original);
    if (!fresh.ok) {
      await this.block(ticket, record, job.event, fresh.reason);
      return;
    }
    const extended = extendScopeFiles(fresh.body, record.paths);
    if (extended === null) {
      await this.block(ticket, record, job.event, 'the ticket has no single Files section');
      return;
    }
    // A write that fails throws here: nothing is persisted and nothing is restarted from the stale body.
    if (extended !== fresh.body) {
      await forge.updateIssueBody(repository, original.event.issue.number, extended);
    }
    await this.commit(ticket, record, { ...record, phase: 'extended' });
    // Counted after the write and the ledger write, so a replay or a failed write counts nothing.
    metrics.inc('forgehands_scope_requests_total', { outcome: 'extended' });
    const current = this.host.jobs.scopeRequests.get(ticket);
    if (current?.phase === 'extended') await this.restart(ticket, current);
  }

  // Queues the worker again through the ordinary ledger, so its dependency and eligibility checks apply on the fresh body. Its key is the
  // request's, and the ID of the queued run is persisted, so a crash after the queueing finds it and queues nothing twice.
  private async restart(ticket: string, record: ScopeRequestRecord): Promise<void> {
    const { config, jobs, logger, now } = this.host;
    // A persisted restart ID is the proof that the worker was queued; the run may be pruned later, and a replay must not queue it again.
    if (record.restartJobId) return;
    const existing = jobs.list().find((job) => job.key === restartKey(ticket, record.jobId));
    if (existing) {
      await this.commit(ticket, record, { ...record, restartJobId: existing.id });
      return;
    }
    const original = this.originalOf(record);
    const approval = jobs.list().find((job) => job.id === record.plannerJobId);
    if (!original) {
      await this.block(ticket, record, approval?.event, 'the original run is gone');
      return;
    }
    const repository = original.event.repository.full_name;
    if (isDry(config, repository)) return;
    const fresh = await this.readTicket(repository, original);
    if (!fresh.ok) {
      await this.block(ticket, record, approval?.event ?? original.event, fresh.reason);
      return;
    }
    const event: ForgeEvent = {
      ...original.event,
      issue: {
        ...original.event.issue,
        title: fresh.title,
        body: fresh.body,
        comments: fresh.comments,
        labels: fresh.labels,
      },
    };
    const job = jobs.add({
      key: restartKey(ticket, record.jobId),
      label: original.label,
      event,
      status: 'queued',
      created: now(),
    });
    try {
      await this.commit(ticket, record, { ...record, restartJobId: job.id });
    } catch (error) {
      // The run is taken back out of the ledger, so the next pass queues it again instead of leaving an orphan.
      jobs.remove(job.id);
      logger.error('could not persist the restart of ' + ticket + ':', (error as Error).message);
    }
  }

  private async queue(ticket: string, record: ScopeRequestRecord): Promise<void> {
    const { config, jobs, logger, now } = this.host;
    const existing = this.jobFor(ticket, record);
    if (existing) {
      // A job queued before a restart is recovered by its key, so the request never gets a second planner run.
      await this.commit(ticket, record, { ...record, phase: 'planning', plannerJobId: existing.id });
      return;
    }
    const original = jobs.list().find((job) => job.id === record.jobId);
    const split = config.splitLabel;
    if (!original || !split || !this.host.isPlannerLabel(split)) {
      if (!original) logger.error(ticket + ': a scope request has no original job; it is blocked without a hand-over');
      await this.block(ticket, record, original?.event, 'no planner route');
      return;
    }
    const job = jobs.add({
      key: scopeKey(ticket, record.jobId),
      label: split,
      event: approvalEvent(original.event, split, record),
      status: 'queued',
      created: now(),
    });
    try {
      await this.commit(ticket, record, { ...record, phase: 'planning', plannerJobId: job.id });
    } catch (error) {
      // The job is taken back out of the ledger, so the next pass queues it again instead of leaving an orphan.
      jobs.remove(job.id);
      logger.error('could not persist the scope approval of ' + ticket + ':', (error as Error).message);
    }
  }

  // Persists the new record; on a failed write the previous record is restored in memory, and the error is raised to the caller.
  private async commit(ticket: string, previous: ScopeRequestRecord, next: ScopeRequestRecord): Promise<void> {
    const { jobs, now } = this.host;
    jobs.scopeRequests.set(ticket, next);
    try {
      await jobs.persist(now());
    } catch (error) {
      jobs.scopeRequests.set(ticket, previous);
      throw error;
    }
  }

  private async block(
    ticket: string,
    record: ScopeRequestRecord,
    event: ForgeEvent | undefined,
    reason: string,
  ): Promise<void> {
    const { logger } = this.host;
    try {
      await this.commit(ticket, record, { ...record, phase: 'blocked' });
    } catch (error) {
      logger.error('could not persist the blocked scope request of ' + ticket + ':', (error as Error).message);
      return;
    }
    logger.error('scope request of ' + ticket + ' is handed to a human: ' + reason);
    // Counted after the write, as the hand-back counts its own outcomes.
    metrics.inc('forgehands_scope_requests_total', { outcome: 'blocked' });
    if (!event) return;
    try {
      await this.host.markForHuman(event, HANDOFF_TEXT, 'scope_handback');
    } catch (error) {
      logger.error('could not hand the scope request of ' + ticket + ' to a human:', (error as Error).message);
    }
  }
}
