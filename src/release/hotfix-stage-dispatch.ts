import { readCappedBody } from '../forge/knowledge.ts';
import { decodeRecord } from '../utils/decoder.ts';
import { nativeHotfixStageRunId } from './hotfix-stage-native.ts';
import {
  claimHotfixStageDispatch,
  encodeHotfixStageDispatch,
  hotfixStageDispatchRun,
  readHotfixStageReceipt,
} from './hotfix-stage-receipt.ts';

const project = 'marcel/forgehands';
const path = '/api/v1/repos/' + project + '/actions/workflows/hotfix-stage-anchor.yaml/dispatches';
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;
const unknown = { status: 'dispatch_unconfirmed' } as const;

export interface HotfixStageDispatch {
  enabled: boolean;
  dryRun: boolean;
  /** A dedicated Actions staging-service token, never the worker or publish credential. */
  stageToken: string;
}

export async function dispatchVerifiedHotfixStage(
  input: HotfixStageDispatch & {
    repository: string;
    pullNumber: number;
    reviewedSha: string;
    directory: string;
  },
  send: typeof fetch = fetch,
) {
  if (
    input.enabled !== true ||
    input.dryRun !== false ||
    input.repository !== project ||
    !/^[\x21-\x7e]{1,512}$/.test(input.stageToken)
  )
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

  // Forgejo's 201 names a run, not successful attestation or permission to publish.
  // Never resend an uncertain POST; reconcile in Forgejo Actions using the receipt digest in the run title.
  try {
    const response = await send(new URL(path, 'https://git.szb.marcel.codes'), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: {
        authorization: 'token ' + input.stageToken,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ref: 'master', inputs, return_run_info: true }),
    });
    if (response.status !== 201) {
      void response.body?.cancel().catch(() => undefined);
      return unknown;
    }
    const body = await readCappedBody(response, 16 * 1024);
    if (!body) return unknown;
    const decoded = decodeRecord(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)));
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
