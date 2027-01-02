import { createHash } from 'node:crypto';
import type { AuditInput } from '../store/audit.ts';
import { isExactSha } from '../utils/redact.ts';
import { prAuditCorrelation, ticketAuditCorrelation } from './audit-context.ts';

// The refusals that end a decision on a head: a human or a policy stopped the merge. Waiting states (an approval or a review still to come)
// repeat on every look and change nothing, so they are not audited.
const REFUSALS = new Set([
  'blocked',
  'ci_not_green',
  'contract_checks_missing',
  'contract_human',
  'factory_security_review',
  'daily_limit',
  'held',
  'held_label',
  'hotfix_requires_release_flow',
  'no_valid_review',
  'not_mergeable',
  'protected_paths',
  'risk_checks_missing',
  'risk_human',
  'risk_stale',
  'risk_unavailable',
]);

// A digest of the outcome, used only to tell two real decisions on one head apart (see sourceKey in the audit store).
function outcomeDigest(outcome: string): string {
  return createHash('sha256')
    .update('merge:' + outcome, 'utf8')
    .digest('hex');
}

/**
 * The audit record of one merge decision on the head it was made for. A merge is `accepted`; a failed merge call is `unknown`
 * because Forgejo may have merged it anyway; a refusal is `rejected` with the policy reason. Returns undefined for a waiting state.
 */
export function mergeDecisionAudit(decision: {
  repository: string;
  number: number;
  issue?: number;
  outcome: string;
  sha: string | null;
  policyDigest: string;
  occurredAt: number;
}): AuditInput | undefined {
  let outcome: AuditInput['outcome'];
  let reasonCode: AuditInput['reasonCode'];
  if (decision.outcome === 'merged') {
    outcome = 'accepted';
    reasonCode = 'completed';
  } else if (decision.outcome === 'merge_failed') {
    outcome = 'unknown';
    reasonCode = 'failed';
  } else if (REFUSALS.has(decision.outcome)) {
    outcome = 'rejected';
    reasonCode = 'policy';
  } else {
    return undefined;
  }
  const repository = decision.repository.toLowerCase();
  const revision = isExactSha(decision.sha) ? decision.sha : undefined;
  return {
    sourceKey: {
      producer: 'forgehands',
      repository,
      pullRequest: decision.number,
      digest: outcomeDigest(decision.outcome),
      ...(revision !== undefined ? { revision } : {}),
    },
    correlationId:
      decision.issue !== undefined
        ? ticketAuditCorrelation(repository, decision.issue)
        : prAuditCorrelation(repository, decision.number),
    repository,
    pullRequest: decision.number,
    ...(decision.issue !== undefined ? { issue: decision.issue } : {}),
    ...(revision !== undefined ? { revision } : {}),
    policyDigest: decision.policyDigest,
    scope: { kind: 'pull_request', repository, pullRequest: decision.number },
    actor: 'system',
    source: 'forgehands',
    type: 'merge',
    outcome,
    reasonCode,
    occurredAt: decision.occurredAt,
  };
}

/**
 * The audit record of a verified revert: the merge of pull request `number` was undone by the merged revert `revert`. The original
 * correlation is kept so the revert sits in the same timeline as the merge it undid.
 */
export function revertMergeAudit(
  repository: string,
  number: number,
  revert: number,
  sha: string | null,
  occurredAt: number,
): AuditInput {
  const name = repository.toLowerCase();
  const revision = isExactSha(sha) ? sha : undefined;
  return {
    sourceKey: { producer: 'forgejo', repository: name, pullRequest: revert },
    correlationId: prAuditCorrelation(name, number),
    repository: name,
    pullRequest: number,
    ...(revision !== undefined ? { revision } : {}),
    scope: { kind: 'pull_request', repository: name, pullRequest: number },
    evidence: [{ kind: 'pull_request', id: revert }],
    actor: 'system',
    source: 'forgehands',
    type: 'revert',
    outcome: 'accepted',
    reasonCode: 'completed',
    occurredAt,
  };
}
