import { confirmHotfixTag } from './hotfix-confirm-tag.ts';
import { readHotfixOperatorApproval } from './hotfix-operator-approval.ts';
import { readNativeHotfixStage } from './hotfix-stage-native.ts';
import { readHotfixStageReceipt } from './hotfix-stage-receipt.ts';

type Candidate = Parameters<typeof confirmHotfixTag>[0];
type TagRuntime = Parameters<typeof confirmHotfixTag>[1];

/** Protected runner entry: no consumer-controlled approval callback is accepted. */
export async function confirmHotfixDispatch(
  selection: Omit<Candidate, 'binding' | 'publishedBaseSha' | 'fixSha'>,
  runtime: Omit<TagRuntime, 'readApproval'> & {
    evidence:
      | { kind: 'local'; directory: string }
      | { kind: 'forgejo'; runId: string; stageService: string; trustedWorkflowCommit(sha: string): boolean };
    tag: string;
    runId: string;
    token: string;
    send?: typeof fetch;
    now?: () => number;
  },
) {
  const { pullNumber, workflowSha, reviewedSha, mergeSha } = selection;
  if (runtime.enabled !== true || runtime.dryRun !== false)
    return { status: 'blocked', reason: 'hotfix_publication_not_enabled' } as const;
  const { evidence, token, send, now } = runtime;
  if (evidence.kind === 'forgejo' && evidence.stageService === runtime.operator)
    return { status: 'blocked', reason: 'hotfix_stage_receipt_unverified' } as const;
  const native =
    evidence.kind === 'forgejo'
      ? await readNativeHotfixStage({ ...evidence, token, pullNumber, reviewedSha }, send, now)
      : null;
  const receipt =
    evidence.kind === 'forgejo'
      ? native?.receipt
      : await readHotfixStageReceipt(evidence.directory, 'marcel/forgehands', pullNumber);
  if (!receipt || receipt.reviewedSha !== reviewedSha)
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
          token,
          stage:
            native && evidence.kind === 'forgejo'
              ? { runId: evidence.runId, completionTime: native.completionTime }
              : undefined,
        },
        send,
        now,
      ),
  });
}
