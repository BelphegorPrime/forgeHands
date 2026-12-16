// Advisory risk at the merge decision boundary: compose the diff and named-check readers into one explanatory record.
// Nothing here authorizes a merge, and the ledger is never read back to justify a later attempt.

import type { RiskRecord } from '../store/jobs.ts';
import type { Forge, PullRequest } from '../types/forge.ts';
import { readRiskChecks } from './checks.ts';
import { readRiskDiff } from './risk-diff.ts';
import type { RiskChange, RiskPolicy } from './risk-rules.ts';
import { assessRisk } from './risk-rules.ts';

// Missing requirements use stable codes, never forge text: an unknown diff and the exact check names the policy names.
const diffCode = 'diff_unknown';
const checkCode = (name: string): string => 'check_missing:' + name;
const migrationCode = (name: string): string => 'migration_proof_missing:' + name;

// A read that threw is reported with a stable code, kept apart from the evidence so it can be logged without becoming a gate.
export type RiskReadFailure = 'diff_read_failed' | 'checks_read_failed';

// The verified changed paths are the transient hand-off to the merge decision: both sides of a rename, sorted and de-duplicated.
// They are deliberately not part of the record or the ledger; an unknown diff carries no paths at all.
function verifiedPaths(changes: RiskChange[]): string[] {
  const paths = new Set<string>();
  for (const change of changes) {
    paths.add(change.path);
    if (change.kind === 'renamed' && change.previousPath !== undefined) paths.add(change.previousPath);
  }
  return [...paths].sort();
}

// The gates are requirements (a human is wanted, a security review is wanted), never evidence that they passed.
export async function evaluatePullRiskDetailed(
  forge: Forge,
  repository: string,
  pr: PullRequest,
  policy: RiskPolicy,
  now: number,
  onReadFailure: (code: RiskReadFailure) => void = () => {},
): Promise<{ record: RiskRecord; paths: string[] | null }> {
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
  const record: RiskRecord = {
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
  return { record, paths: diff.status === 'complete' ? verifiedPaths(diff.changes) : null };
}

export async function evaluatePullRisk(
  forge: Forge,
  repository: string,
  pr: PullRequest,
  policy: RiskPolicy,
  now: number,
  onReadFailure: (code: RiskReadFailure) => void = () => {},
): Promise<RiskRecord> {
  const { record } = await evaluatePullRiskDetailed(forge, repository, pr, policy, now, onReadFailure);
  return record;
}
