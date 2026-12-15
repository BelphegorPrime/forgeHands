import type { AuditInput, AuditOutcome, AuditReasonCode, AuditScope, AuditSourceKey } from '../store/audit.ts';
import type { JobStore } from '../store/jobs.ts';
import type { ForgeEvent, Logger } from '../types.ts';
import { prAuditCorrelation, safeAudit, ticketAuditCorrelation } from './audit-context.ts';

/** The audit store takes a bounded lower-case token, never a free-form label, so a configured route label maps onto one deterministically. */
function auditRouteToken(label: string): string {
  const token = label
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 32);
  return /^[a-z]/.test(token) ? token : 'route';
}

/** A numeric forge id from an event field that may be a number or a decimal string; anything else is dropped. */
function auditEventNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

// The scope, correlation id and de-duplicating sourceKey of one delivery. Only numeric ids go in, so a repeated delivery derives the same eventId.
function auditSubject(event: ForgeEvent): { scope: AuditScope; correlationId: string; sourceKey: AuditSourceKey } {
  const repository = event.repository.full_name.toLowerCase();
  const sourceKey: AuditSourceKey = { producer: 'forgejo', repository };
  const comment = auditEventNumber(event.comment?.id) ?? auditEventNumber(event.same_head_review?.comment_id);
  if (comment !== undefined) sourceKey.comment = comment;
  const review = auditEventNumber(event.review?.id);
  if (review !== undefined) sourceKey.review = review;
  if (event.pull_request) {
    const pullRequest = event.pull_request.number;
    sourceKey.pullRequest = pullRequest;
    return {
      scope: { kind: 'pull_request', repository, pullRequest },
      correlationId: prAuditCorrelation(repository, pullRequest),
      sourceKey,
    };
  }
  const issue = event.issue.number;
  sourceKey.issue = issue;
  return {
    scope: { kind: 'ticket', repository, issue },
    correlationId: ticketAuditCorrelation(repository, issue),
    sourceKey,
  };
}

/** What the audit needs from the dispatcher, read at call time (see ./push-review.ts). */
export interface DeliveryAuditHost {
  readonly jobs: Pick<JobStore, 'recordAudit'>;
  readonly logger: Logger;
  readonly now: () => number;
}

/** Writes one audit record per delivery decision (see ./admission.ts). */
export class DeliveryAudit {
  private readonly host: DeliveryAuditHost;

  constructor(host: DeliveryAuditHost) {
    this.host = host;
  }

  /**
   * Best effort only: an audit failure or duplicate must never change whether a run starts, retries or is admitted.
   * `safeAudit` swallows a throw or a refused input, and no call here adds an await.
   */
  auditDelivery(
    event: ForgeEvent,
    type: 'issue' | 'route',
    outcome: AuditOutcome,
    reasonCode: AuditReasonCode,
    routeLabel?: string,
  ): void {
    const { scope, correlationId, sourceKey } = auditSubject(event);
    const input: AuditInput = {
      sourceKey,
      correlationId,
      repository: event.repository.full_name.toLowerCase(),
      ...(event.pull_request ? { pullRequest: event.pull_request.number } : { issue: event.issue.number }),
      ...(routeLabel !== undefined ? { route: auditRouteToken(routeLabel) } : {}),
      scope,
      actor: 'unknown',
      source: 'forgejo',
      type,
      outcome,
      reasonCode,
      occurredAt: this.host.now(),
    };
    safeAudit(this.host.jobs, input, this.host.logger);
  }

  /** The safe writer for records of other decisions (a merge, a revert): the same best effort as a delivery record. */
  record(input: AuditInput): void {
    safeAudit(this.host.jobs, input, this.host.logger);
  }
}
