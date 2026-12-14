import { agentBranch } from '../../utils/bot-rules.ts';
import type { JobStore } from '../../store/jobs.ts';
import type { Forge } from '../../types/forge.ts';
import { proposeHotfixForwardPort } from './forward-pr.ts';
import { storedHotfixForPull } from './worker.ts';

type Proposal = Parameters<typeof proposeHotfixForwardPort>[0];
type Evidence = Proposal['evidence'];
type ReadForge = Pick<Forge, 'getPull' | 'branchTip'> & Required<Pick<Forge, 'getRepository'>>;
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;
const oid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && /[1-9a-f]/.test(value);
const defaultRef = /^(?!ai\/|release\/)[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

/** Explicit handoff for a trusted caller with durable approval results; never called by ordinary merge or webhook intake. */
export async function forwardConfirmedHotfix(input: {
  enabled: boolean;
  dryRun: boolean;
  repository: string;
  issue: number;
  pullNumber: number;
  /** Trusted isolated Git snapshot; its refs and commit trees are independently checked in the proposal. */
  directory: string;
  ledger: Pick<JobStore, 'list'>;
  forge: ReadForge;
  writer: Proposal['writer'];
  releaseEvidence: Pick<Evidence, 'operator' | 'approval' | 'required' | 'checks'>;
}) {
  if (input.enabled !== true || input.dryRun !== false) return blocked('forward_port_not_enabled');
  const { repository, issue, pullNumber, forge, releaseEvidence } = input;
  if (
    !/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(repository) ||
    !Number.isSafeInteger(issue) ||
    issue <= 0 ||
    !Number.isSafeInteger(pullNumber) ||
    pullNumber <= 0
  )
    return blocked('forward_port_invalid_evidence');

  const source = agentBranch(issue);
  // The merged worker is terminal and therefore absent from the active-only ledger view.
  const binding = storedHotfixForPull(input.ledger.list(), repository, source);
  if (!binding) return blocked('forward_port_worker_unverified');
  const { approval, operator } = releaseEvidence;
  if (
    approval.confirmed !== true ||
    approval.repository !== repository ||
    approval.issue !== issue ||
    approval.pullNumber !== pullNumber ||
    approval.releaseBranch !== binding.branch ||
    approval.releaseBaseSha !== binding.baseSha ||
    typeof approval.confirmedBy !== 'string' ||
    typeof operator !== 'string' ||
    !/^[a-z0-9_.-]+$/i.test(operator) ||
    approval.confirmedBy.toLowerCase() !== operator.toLowerCase() ||
    !oid(approval.headSha) ||
    !oid(approval.mergeSha)
  )
    return blocked('forward_port_not_confirmed');

  try {
    const pull = await forge.getPull(repository, pullNumber);
    if (
      pull?.number !== pullNumber ||
      pull.state !== 'closed' ||
      pull.merged !== true ||
      pull.head?.ref !== source ||
      pull.head?.repo?.full_name?.toLowerCase() !== repository ||
      pull.head?.sha !== approval.headSha ||
      pull.base?.ref !== binding.branch ||
      (Object.hasOwn(pull.base, 'repo') && pull.base.repo?.full_name?.toLowerCase() !== repository) ||
      pull.merge_commit_sha !== approval.mergeSha
    )
      return blocked('forward_port_merge_unverified');

    const { default_branch: destination } = await forge.getRepository(repository);
    if (typeof destination !== 'string' || !defaultRef.test(destination))
      return blocked('forward_port_refs_unverified');
    const [defaultSha, releaseSha] = await Promise.all([
      forge.branchTip(repository, destination),
      forge.branchTip(repository, binding.branch),
    ]);
    if (!oid(defaultSha) || releaseSha !== approval.mergeSha) return blocked('forward_port_refs_changed');

    // Take the historical base from the persisted worker binding, not the current PR base branch metadata.
    return await proposeHotfixForwardPort({
      repository,
      issue,
      verifiedMerge: {
        directory: input.directory,
        pullNumber,
        releaseBranch: binding.branch,
        releaseBaseSha: binding.baseSha,
        defaultBranch: destination,
        defaultSha,
        approvedHeadSha: approval.headSha,
        mergedSha: approval.mergeSha,
      },
      writer: input.writer,
      evidence: {
        ...releaseEvidence,
        merge: {
          repository,
          issue,
          pullNumber,
          releaseBranch: binding.branch,
          releaseBaseSha: binding.baseSha,
          headSha: pull.head.sha,
          mergeSha: pull.merge_commit_sha,
          merged: true,
        },
      },
    });
  } catch {
    return blocked('forward_port_unavailable');
  }
}
