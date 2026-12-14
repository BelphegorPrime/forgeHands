import type { Forge } from '../../types/forge.ts';
import { decodeRecord } from '../../utils/decoder.ts';
import { nativeHotfixStageRunId } from './stage-native.ts';
import {
  claimHotfixStageDispatch,
  encodeHotfixStageDispatch,
  hotfixStageDispatchRun,
  readHotfixStageReceipt,
} from './stage-receipt.ts';

const validRepo = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/;
const workflow = 'hotfix-stage-anchor.yaml';
// The stage workflow runs on the protected default branch of the repository being staged.
const ref = 'master';
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;
const unknown = { status: 'dispatch_unconfirmed' } as const;

export interface HotfixStageDispatch {
  enabled: boolean;
  dryRun: boolean;
  /**
   * The forge of the repository, with the forge's configured token. Operator decision (2026-12-14): the staging dispatch uses the same
   * credential as the other hotfix calls, so a forge without `dispatchWorkflow` cannot stage.
   */
  forge: Required<Pick<Forge, 'dispatchWorkflow'>>;
}

export async function dispatchVerifiedHotfixStage(
  input: HotfixStageDispatch & {
    repository: string;
    pullNumber: number;
    reviewedSha: string;
    directory: string;
  },
) {
  if (input.enabled !== true || input.dryRun !== false || !validRepo.test(input.repository))
    return blocked('hotfix_stage_dispatch_disabled');
  const receipt = await readHotfixStageReceipt(input.directory, input.repository, input.pullNumber);
  const inputs = receipt && encodeHotfixStageDispatch(receipt);
  if (!receipt || !inputs || receipt.reviewedSha !== input.reviewedSha)
    return blocked('hotfix_stage_receipt_unconfirmed');
  const claim = await claimHotfixStageDispatch(input.directory, receipt, inputs.receipt_digest);
  if (claim === 'previous') {
    const runId = await hotfixStageDispatchRun(input.directory, receipt, inputs.receipt_digest);
    return runId
      ? ({ status: 'already_dispatched', runId } as const)
      : ({ status: 'dispatch_already_attempted', digest: inputs.receipt_digest } as const);
  }
  if (claim !== 'claimed') return blocked('hotfix_stage_dispatch_slot_unavailable');

  // The forge's answer names a run, not successful attestation or permission to publish.
  // Never resend an uncertain start; reconcile in Forgejo Actions using the receipt digest in the run title.
  try {
    const answer = await input.forge.dispatchWorkflow(input.repository, workflow, ref, inputs);
    const decoded = decodeRecord(answer);
    if (!decoded.ok || typeof decoded.value.id !== 'number' || !nativeHotfixStageRunId(String(decoded.value.id)))
      return unknown;
    const runId = String(decoded.value.id);
    const persisted = await hotfixStageDispatchRun(input.directory, receipt, inputs.receipt_digest, runId);
    return persisted
      ? ({ status: 'dispatched', runId } as const)
      : { ...unknown, runId, digest: inputs.receipt_digest };
  } catch {
    return unknown;
  }
}
