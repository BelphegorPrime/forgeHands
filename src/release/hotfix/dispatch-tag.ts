import { confirmHotfixTag } from './confirm-tag.ts';
import { readHotfixOperatorApproval } from './operator-approval.ts';
import { readNativeHotfixStage } from './stage-native.ts';
import type { Forge } from '../../types/forge.ts';
import { readHotfixStageReceipt } from './stage-receipt.ts';

type Candidate = Parameters<typeof confirmHotfixTag>[0];
type TagRuntime = Parameters<typeof confirmHotfixTag>[1];

/** Protected runner entry: no consumer-controlled approval callback is accepted. */
export async function confirmHotfixDispatch(
  /** The repository the protected runner operates on: its receipt and its stage run must belong to it. */
  selection: Omit<Candidate, 'binding' | 'publishedBaseSha' | 'fixSha'> & { repository: string },
  runtime: Omit<TagRuntime, 'readApproval'> & {
    evidence:
      | { kind: 'local'; directory: string }
      | { kind: 'forgejo'; runId: string; stageService: string; trustedWorkflowCommit(sha: string): boolean };
    tag: string;
    runId: string;
    /** The forge the protected runner reads runs through (the configured forge token, AGENTS.md). */
    forge: Required<Pick<Forge, 'actionRun' | 'actionRunJobs'>>;
    now?: () => number;
  },
) {
  const { pullNumber, workflowSha, reviewedSha, mergeSha, repository } = selection;
  if (runtime.enabled !== true || runtime.dryRun !== false)
    return { status: 'blocked', reason: 'hotfix_publication_not_enabled' } as const;
  const { evidence, forge, now } = runtime;
  if (evidence.kind === 'forgejo' && evidence.stageService === runtime.operator)
    return { status: 'blocked', reason: 'hotfix_stage_receipt_unverified' } as const;
  const native =
    evidence.kind === 'forgejo'
      ? await readNativeHotfixStage({ ...evidence, repository, pullNumber, reviewedSha }, forge, now)
      : null;
  const receipt =
    evidence.kind === 'forgejo'
      ? native?.receipt
      : await readHotfixStageReceipt(evidence.directory, repository, pullNumber);
  if (!receipt || receipt.reviewedSha !== reviewedSha || receipt.binding.repository !== repository)
    return { status: 'blocked', reason: 'hotfix_stage_receipt_unverified' } as const;
  const { binding, publishedBaseSha, fixSha } = receipt;
  const candidate = { ...selection, binding, publishedBaseSha, fixSha };
  const { enabled, operator, tag, runId } = runtime;
  return confirmHotfixTag(candidate, {
    ...runtime,
    readApproval: () =>
      readHotfixOperatorApproval(
        {
          binding,
          pullNumber,
          publishedBaseSha,
          fixSha,
          workflowSha,
          headSha: reviewedSha,
          mergeSha,
          tag,
          enabled,
          operator,
          runId,
          stage:
            native && evidence.kind === 'forgejo'
              ? { runId: evidence.runId, completionTime: native.completionTime }
              : undefined,
        },
        forge,
        now,
      ),
  });
}
