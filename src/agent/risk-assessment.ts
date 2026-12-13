// Advisory risk at the merge decision boundary: compose the diff and named-check readers into one explanatory record.
// Nothing here authorizes a merge, and the ledger is never read back to justify a later attempt.
import type { PullRequest, Forge } from '../types/forge.ts';
import type { RiskRecord } from '../store/jobs.ts';
import { readRiskChecks } from './checks.ts';
import { readRiskDiff } from './risk-diff.ts';
import type { RiskPolicy } from './risk-rules.ts';
import { assessRisk } from './risk-rules.ts';

// Missing requirements use stable codes, never forge text: an unknown diff and the exact check names the policy names.
const diffCode = 'diff_unknown';
const checkCode = (name: string): string => 'check_missing:' + name;
const migrationCode = (name: string): string => 'migration_proof_missing:' + name;

// A read that threw is reported with a stable code, kept apart from the evidence so it can be logged without becoming a gate.
export type RiskReadFailure = 'diff_read_failed' | 'checks_read_failed';

// The gates are requirements (a human is wanted, a security review is wanted), never evidence that they passed.
export async function evaluatePullRisk(
  forge: Forge,
  repository: string,
  pr: PullRequest,
  policy: RiskPolicy,
  now: number,
  onReadFailure: (code: RiskReadFailure) => void = () => {},
): Promise<RiskRecord> {
  const head = String(pr.head?.sha ?? '');
  const diff = await readRiskDiff(forge, repository, pr.number, head, () => onReadFailure('diff_read_failed'));
  const assessment = assessRisk(policy, diff);
  const required = assessment.gates.requiredChecks;
  const migration = assessment.gates.migrationProofChecks;
  const names = [...new Set([...required, ...migration])];
  const { missing } =
    names.length === 0
      ? { missing: [] as string[] }
      : await readRiskChecks(forge, repository, head, names, new Set(policy.trustedCheckPublishers ?? []), () =>
          onReadFailure('checks_read_failed'),
        );
  const missingNames = new Set(missing);
  const missingEvidence: string[] = [];
  if (diff.status !== 'complete') missingEvidence.push(diffCode);
  for (const name of required) if (missingNames.has(name)) missingEvidence.push(checkCode(name));
  for (const name of migration) if (missingNames.has(name)) missingEvidence.push(migrationCode(name));
  return {
    repository: repository.toLowerCase(),
    pullRequest: pr.number,
    head,
    mergeBase: assessment.diff?.mergeBase ?? null,
    assessedAt: now,
    policyRevision: policy.revision,
    mode: policy.mode,
    severity: assessment.severity,
    matchedRuleIds: assessment.matchedRuleIds,
    gates: { ...assessment.gates },
    missingEvidence,
  };
}
