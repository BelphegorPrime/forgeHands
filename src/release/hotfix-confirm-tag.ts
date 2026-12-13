import { decodeRecord } from '../utils/decoder.ts';
import { commitReleaseTag, type PipelineTags } from './commit-tag.ts';
import { verifyHotfixPublicationCandidate } from './hotfix-publication-gate.ts';
import { readHotfixWorker } from './hotfix-worker.ts';

type Candidate = Parameters<typeof verifyHotfixPublicationCandidate>[0];

const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;

/** Trusted runner only: approval must be read from its authenticated control plane, not supplied by the release PR. */
export async function confirmHotfixTag(
  candidate: Candidate,
  runtime: {
    enabled: boolean;
    dryRun: boolean;
    operator: string;
    readApproval(repository: string, issue: number, pullNumber: number): Promise<unknown>;
    tags: PipelineTags;
  },
) {
  if (runtime.enabled !== true || runtime.dryRun !== false || !/^[a-z0-9][a-z0-9_.-]*$/.test(runtime.operator))
    return blocked('hotfix_publication_not_enabled');

  const binding = readHotfixWorker(candidate.binding);
  if (!binding || !Number.isSafeInteger(candidate.pullNumber) || candidate.pullNumber < 1)
    return blocked('hotfix_publication_identity_unverified');
  const tag = 'v' + binding.nextVersion;
  try {
    const approval = decodeRecord(await runtime.readApproval(binding.repository, binding.issue, candidate.pullNumber));
    if (
      !approval.ok ||
      approval.value.confirmed !== true ||
      approval.value.confirmedBy !== runtime.operator ||
      approval.value.repository !== binding.repository ||
      approval.value.issue !== binding.issue ||
      approval.value.commentId !== binding.commentId ||
      approval.value.pullNumber !== candidate.pullNumber ||
      approval.value.releaseBranch !== binding.branch ||
      approval.value.releaseBaseSha !== binding.baseSha ||
      approval.value.publishedBaseSha !== candidate.publishedBaseSha ||
      approval.value.fixSha !== candidate.fixSha ||
      approval.value.headSha !== candidate.reviewedSha ||
      approval.value.mergeSha !== candidate.mergeSha ||
      approval.value.tag !== tag
    )
      return blocked('hotfix_publication_approval_unverified');

    const checked = await verifyHotfixPublicationCandidate({ ...candidate, binding });
    if (checked.status !== 'verified') return checked;
    return await commitReleaseTag(
      {
        status: 'verified',
        repository: checked.repository,
        pullRequest: checked.pullNumber,
        tag: checked.tag,
        commitSha: checked.mergeSha,
      },
      runtime.tags,
    );
  } catch {
    return blocked('hotfix_publication_evidence_unavailable');
  }
}
