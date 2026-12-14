import { agentBranch } from '../../utils/bot-rules.ts';
import type { PullRequest } from '../../types/forge.ts';
import { createHotfixMetadataCommit } from './metadata-commit.ts';
import { dispatchVerifiedHotfixStage, type HotfixStageDispatch } from './stage-dispatch.ts';
import { writeHotfixStageReceipt } from './stage-receipt.ts';
import { hotfixPullMatches, readHotfixWorker } from './worker.ts';

interface StageTransport {
  readPull(number: number): Promise<PullRequest | null>;
  readBranch(ref: string): Promise<string | null>;
  /** Promote only expected -> next, atomically checking the exact remote ref. */
  advance(ref: string, expected: string, next: string): Promise<void>;
}

const block = (reason: string) => ({ status: 'blocked', reason }) as const;

/** Internal composition boundary. The caller must authorize the stage and bind the transport to the verified Forgejo repository. */
export async function stageHotfixMetadata(
  input: Parameters<typeof createHotfixMetadataCommit>[0] & {
    pullNumber: number;
    transport: StageTransport;
    receiptsDirectory?: string;
    dispatch?: HotfixStageDispatch;
  },
  send: typeof fetch = fetch,
) {
  const { directory, pullNumber, publishedBaseSha, fixSha, transport } = input;
  if (input.dispatch?.dryRun) return block('hotfix_stage_dry_run');
  if (input.dispatch?.enabled && !input.receiptsDirectory) return block('hotfix_stage_receipt_directory_required');
  const validated = readHotfixWorker(input.binding);
  if (!validated || !Number.isSafeInteger(pullNumber) || pullNumber <= 0) return block('hotfix_invalid_stage_input');
  const binding = validated;
  const prepared = createHotfixMetadataCommit({ directory, binding, publishedBaseSha, fixSha });
  if (prepared.status !== 'prepared') return prepared;
  const headRef = 'refs/heads/' + agentBranch(binding.issue);
  const baseRef = 'refs/heads/' + binding.branch;
  const next = prepared.commit;

  async function observe() {
    const [base, head, pull] = await Promise.all([
      transport.readBranch(baseRef),
      transport.readBranch(headRef),
      transport.readPull(pullNumber),
    ]);
    if (
      base !== binding.baseSha ||
      (head !== fixSha && head !== next) ||
      !pull ||
      pull.base?.repo?.full_name?.toLowerCase() !== binding.repository ||
      !hotfixPullMatches(binding, pull, pullNumber, head)
    )
      return null;
    return head;
  }

  async function recorded(alreadyPresent: boolean) {
    if (
      input.receiptsDirectory !== undefined &&
      !(await writeHotfixStageReceipt(input.receiptsDirectory, {
        binding,
        pullNumber,
        publishedBaseSha,
        fixSha,
        reviewedSha: next,
      }))
    )
      return block('hotfix_stage_receipt_unconfirmed');
    if (!input.dispatch || !input.receiptsDirectory) return { status: 'staged', commit: next, alreadyPresent } as const;
    const dispatch = await dispatchVerifiedHotfixStage(
      {
        ...input.dispatch,
        repository: binding.repository,
        pullNumber,
        reviewedSha: next,
        directory: input.receiptsDirectory,
      },
      send,
    );
    return { status: 'staged', commit: next, alreadyPresent, dispatch } as const;
  }

  try {
    const before = await observe();
    if (before === null) return block('hotfix_stage_target_stale');
    if (before === next) return recorded(true);

    try {
      await transport.advance(headRef, fixSha, next);
    } catch {
      // An interrupted push can already have landed. Read back once; never retry the write here.
    }
    if ((await observe()) !== next) return block('hotfix_stage_unconfirmed');
    return recorded(false);
  } catch {
    return block('hotfix_stage_evidence_unavailable');
  }
}
