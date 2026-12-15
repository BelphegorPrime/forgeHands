// The audit inputs of the operator's own acts: a hand-over to a human, the transitions of a decision (answer or expiry), and the control
// actions (drain, pause, resume and the limit overrides), accepted or refused after authentication. Each input is built from ids, fixed codes
// and the time only. No comment, reason, prompt or credential goes into an event: the human's free text stays where it was written.
import { createHash } from 'node:crypto';
import type { AuditInput, AuditReasonCode, AuditScope } from '../store/audit.ts';
import type { DecisionRecord } from '../types/decision.ts';
import { ticketAuditCorrelation } from './audit-context.ts';

export type ControlAuditAction = 'drain' | 'pause' | 'resume' | 'limits_set' | 'limits_clear';
export type DecisionTransition = 'retry' | 'reject' | 'defer' | 'expired';

const sha = (parts: string[]): string => createHash('sha256').update(parts.join('|'), 'utf8').digest('hex');

// A control action names no ticket, so its correlation is a canonical UUID derived from the action (the audit accepts a UUID or a ticket
// form only, and a ticket form would make a ticket identity out of a global action).
export function controlCorrelation(action: ControlAuditAction): string {
  const hex = sha(['control-correlation', action]).slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = ((Number.parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  const text = hex.join('');
  return [text.slice(0, 8), text.slice(8, 12), text.slice(12, 16), text.slice(16, 20), text.slice(20, 32)].join('-');
}

/** The hand-over of a ticket to a human: the ticket's correlation, and a digest of the run it came from (a replay keeps one event). */
export function handoverAuditInput(
  repository: string,
  issue: number,
  runKey: string,
  started: number,
  at: number,
): AuditInput {
  return {
    sourceKey: { producer: 'forgehands', repository, issue, digest: sha(['handover', runKey, String(started)]) },
    correlationId: ticketAuditCorrelation(repository, issue),
    repository,
    issue,
    actor: 'system',
    source: 'forgehands',
    type: 'handover',
    outcome: 'accepted',
    reasonCode: 'requested',
    occurredAt: at,
    scope: { kind: 'ticket', repository, issue },
  };
}

/**
 * A decision's transition, keyed by the immutable decision ID and the transition: observed twice, it is one event. The actor is the
 * operator for an answer and the system for an expiry, and the reason code is fixed per transition.
 */
export function decisionAuditInput(record: DecisionRecord, transition: DecisionTransition, at: number): AuditInput {
  const { repository, issue } = record;
  const actor = transition === 'expired' ? 'system' : 'operator';
  const reasonCode: AuditReasonCode =
    transition === 'retry'
      ? 'retry'
      : transition === 'reject'
        ? 'rejected'
        : transition === 'defer'
          ? 'requested'
          : 'timeout';
  return {
    sourceKey: { producer: 'forgehands', repository, issue, digest: sha(['decision', record.id, transition]) },
    correlationId: ticketAuditCorrelation(repository, issue),
    repository,
    issue,
    actor,
    source: 'forgehands',
    type: 'resolution',
    outcome: 'accepted',
    reasonCode,
    occurredAt: at,
    scope: { kind: 'ticket', repository, issue },
  };
}

/** The scope of a control action: the repository or the route it names, or the whole instance. Only the named values reach the event. */
export function controlScopeOf(scope: { repository?: string; route?: string }): AuditScope {
  if (scope.repository !== undefined) return { kind: 'repository', repository: scope.repository.toLowerCase() };
  if (scope.route !== undefined) return { kind: 'route', route: routeToken(scope.route) };
  return { kind: 'global' };
}

// The audit names a route with a short lower-case token, and a label such as `ai:ready` does not fit it: colons become dashes, and a label
// that still does not fit is named by a digest of itself. The route's own label stays in the configuration and the ledger's jobs.
export function routeToken(label: string): string {
  const token = label.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  return /^[a-z][a-z0-9_-]{0,31}$/.test(token) ? token : 'route-' + sha(['route', label]).slice(0, 12);
}

/**
 * A control action after authentication: accepted (the write happened) or refused (validation said no). The correlation names the action
 * only; a global or route scope names no repository or ticket, as the audit rules require.
 */
export function controlAuditInput(
  action: ControlAuditAction,
  scope: { repository?: string; route?: string },
  outcome: 'accepted' | 'rejected',
  at: number,
): AuditInput {
  const named = controlScopeOf(scope);
  const scopeText = named.kind === 'repository' ? named.repository : named.kind === 'route' ? named.route : 'global';
  const input: AuditInput = {
    sourceKey: { producer: 'forgehands', digest: sha(['control', action, outcome, named.kind, scopeText, String(at)]) },
    correlationId: controlCorrelation(action),
    actor: 'operator',
    source: 'forgehands',
    type: 'control',
    outcome,
    reasonCode: outcome === 'accepted' ? 'accepted' : 'rejected',
    occurredAt: at,
    scope: named,
  };
  if (named.kind === 'repository') input.repository = named.repository;
  return input;
}
