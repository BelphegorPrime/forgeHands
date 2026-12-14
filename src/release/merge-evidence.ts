import { decodeRecord } from '../utils/decoder.ts';
import { isOperatorRolloutConfirmation } from './operator-rollout.ts';
import { isBoundRolloutObservation } from './rollout-observation.ts';
import { matchTag } from './semver.ts';

const record = (value: unknown) => {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : null;
};
const commit = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && /[1-9a-f]/.test(value);
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;

export interface ReleaseMergePolicy {
  repository: string;
  defaultBranch: string;
  tagPattern: string;
  prerelease: string;
  requiredChecks: readonly { source: string; name: string }[];
}

/**
 * Bind a proposed RC and authorization to a single actual merge. Observations must come
 * from trusted forge and CI adapters; this function grants no permission by itself.
 */
export function assessReleaseMerge(
  policy: ReleaseMergePolicy,
  proposalValue: unknown,
  mergeValue: unknown,
  checksValue: unknown,
  approvalValue: unknown,
  verifiedRcValue?: unknown,
) {
  const proposal = record(proposalValue);
  const merge = record(mergeValue);
  const approval = record(approvalValue);
  if (!proposal || !merge || !approval) return blocked('missing_release_evidence');

  const { tag, pullRequest, headSha, repository } = proposal;
  const { mergeSha } = merge;
  if (
    repository !== policy.repository ||
    typeof tag !== 'string' ||
    !/^[0-9A-Za-z_][0-9A-Za-z_.-]{0,127}$/.test(tag) ||
    !positive(pullRequest) ||
    !commit(headSha)
  )
    return blocked('invalid_release_proposal');
  const version = matchTag(tag, policy.tagPattern);
  if (!version) return blocked('invalid_release_candidate');
  if (version.prerelease.length === 0) {
    const evidence = record(verifiedRcValue);
    const candidate = typeof evidence?.tag === 'string' ? matchTag(evidence.tag, policy.tagPattern) : null;
    if (
      !evidence ||
      evidence.repository !== repository ||
      !candidate ||
      candidate.major !== version.major ||
      candidate.minor !== version.minor ||
      candidate.patch !== version.patch ||
      candidate.prerelease.length !== 2 ||
      candidate.prerelease[0] !== policy.prerelease ||
      !/^[1-9][0-9]*$/.test(candidate.prerelease[1]) ||
      !commit(evidence.commitSha) ||
      typeof evidence.digest !== 'string' ||
      !/^sha256:[0-9a-f]{64}$/.test(evidence.digest) ||
      evidence.verified !== true ||
      evidence.sameBaseTree !== true
    )
      return blocked('invalid_release_candidate');
    const rollout = record(evidence.postRolloutE2e);
    const validAutomatedRollout =
      isBoundRolloutObservation(rollout) &&
      rollout?.tag === evidence.tag &&
      rollout?.commitSha === evidence.commitSha &&
      rollout?.digest === evidence.digest &&
      rollout?.result === 'success' &&
      typeof rollout?.runId === 'string' &&
      /^[0-9A-Za-z_-]{1,128}$/.test(rollout.runId);
    if (
      !validAutomatedRollout &&
      !isOperatorRolloutConfirmation(evidence.operatorRollout, {
        repository,
        tag: String(evidence.tag),
        commitSha: evidence.commitSha,
        digest: evidence.digest,
      })
    )
      return blocked('stable_post_rollout_e2e_missing');
  } else if (
    version.prerelease.length !== 2 ||
    version.prerelease[0] !== policy.prerelease ||
    !/^[1-9][0-9]*$/.test(version.prerelease[1])
  ) {
    return blocked('invalid_release_candidate');
  }

  if (
    merge.merged !== true ||
    merge.repository !== repository ||
    merge.baseBranch !== policy.defaultBranch ||
    merge.pullRequest !== pullRequest ||
    merge.headSha !== headSha ||
    !commit(mergeSha)
  )
    return blocked('merge_not_verified');

  if (
    approval.repository !== repository ||
    approval.pullRequest !== pullRequest ||
    approval.headSha !== headSha ||
    approval.mergeSha !== mergeSha ||
    approval.tag !== tag ||
    approval.confirmed !== true
  )
    return blocked('release_not_confirmed');

  if (!Array.isArray(checksValue) || policy.requiredChecks.length === 0) return blocked('merge_ci_not_green');
  const observations = checksValue.map(record);
  const keys = new Set<string>();
  for (const { source, name } of policy.requiredChecks) {
    const key = JSON.stringify([source, name]);
    if (!source || !name || keys.has(key)) return blocked('invalid_ci_policy');
    keys.add(key);
    const matches = observations.filter((row) => row?.source === source && row.name === name);
    if (matches.length !== 1 || matches[0]?.commitSha !== mergeSha || matches[0].conclusion !== 'success')
      return blocked('merge_ci_not_green');
  }
  return { status: 'verified', repository, pullRequest, tag, commitSha: mergeSha } as const;
}
