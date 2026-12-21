import { metrics } from '../metrics.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { DirectConfig, ForgeEvent, Job, Logger, ScopeRequestRecord } from '../types.ts';

export interface ScopeRoutingHost {
  readonly config: DirectConfig;
  readonly jobs: JobLedger;
  readonly logger: Logger;
  readonly now: () => number;
  isPlannerLabel(label: string): boolean;
  markForHuman(event: ForgeEvent, text: string, reason: string): Promise<void>;
}

const HANDOFF_TEXT = 'ForgeHands: a worker requested a change to the ticket file scope. Please review the request.';

/** A scope approval job is the one internal run that decides on a request; its run has no planner outcome, fallback or delivery check. */
export function isScopeApprovalJob(job: Job): boolean {
  return job.event.scopeApproval !== undefined;
}

// The key depends only on the ticket and the request's original job ID, never on a label event: a repeated reconcile finds the same job again.
function scopeKey(ticket: string, requestJobId: string): string {
  return ticket + ':scope-approval:' + requestJobId;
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

/**
 * Turns each pending scope request into one dedicated planner-style run (a scope approval), once. The request's original job ID and its
 * validated paths are the only inputs; the planner route comes from SPLIT_LABEL. Without a planner route the request is blocked and handed to a
 * human, never sent to a reviewer. Each state change is persisted before the next step, so a restart finds the queued job again.
 */
export class ScopeRouting {
  private readonly host: ScopeRoutingHost;

  constructor(host: ScopeRoutingHost) {
    this.host = host;
  }

  async reconcileScopeRequests(): Promise<void> {
    const { jobs } = this.host;
    for (const [ticket, record] of [...jobs.scopeRequests]) {
      // A failed write leaves this request as it was and the others still get their pass.
      try {
        if (record.phase === 'pending') await this.queue(ticket, record);
        else if (record.phase === 'planning') await this.adoptPlannerJob(ticket, record);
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

  private async adoptPlannerJob(ticket: string, record: ScopeRequestRecord): Promise<void> {
    if (record.plannerJobId && this.host.jobs.list().some((job) => job.id === record.plannerJobId)) return;
    const job = this.jobFor(ticket, record);
    if (!job || job.id === record.plannerJobId) return;
    await this.commit(ticket, record, { ...record, plannerJobId: job.id });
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
      await this.block(ticket, record, original?.event);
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

  private async block(ticket: string, record: ScopeRequestRecord, event: ForgeEvent | undefined): Promise<void> {
    const { logger } = this.host;
    try {
      await this.commit(ticket, record, { ...record, phase: 'blocked' });
    } catch (error) {
      logger.error('could not persist the blocked scope request of ' + ticket + ':', (error as Error).message);
      return;
    }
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
