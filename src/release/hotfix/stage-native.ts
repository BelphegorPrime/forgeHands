import { decodeRecord } from '../../utils/decoder.ts';
import type { Forge } from '../../types/forge.ts';
import { decodeHotfixStageDispatch } from './stage-receipt.ts';

const maxAgeMs = 7 * 24 * 60 * 60_000;
const oid = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s) && /[1-9a-f]/.test(s);
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const timestamp = (value: unknown) => (typeof value === 'string' ? Date.parse(value) : NaN);
const object = (value: unknown) => {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : null;
};

export function nativeHotfixStageRunId(value: string) {
  return /^[1-9][0-9]{0,15}$/.test(value) && positive(Number(value));
}

/** The stage result crosses runner boundaries through Forgejo's native immutable dispatch inputs and successful first job. */
export async function readNativeHotfixStage(
  input: {
    /** The repository the protected runner operates on; the run, its jobs and the receipt must all belong to it. */
    repository: string;
    runId: string;
    pullNumber: number;
    reviewedSha: string;
    stageService: string;
    /** Must be supplied by the protected runner against its trusted master history, not by dispatch inputs. */
    trustedWorkflowCommit(sha: string): boolean;
  },
  forge: Required<Pick<Forge, 'actionRun' | 'actionRunJobs'>>,
  now = () => Date.now(),
) {
  const { repository, runId, pullNumber, reviewedSha, stageService, trustedWorkflowCommit } = input;
  if (
    !/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(repository) ||
    !nativeHotfixStageRunId(runId) ||
    !positive(pullNumber) ||
    !oid(reviewedSha) ||
    !/^[a-z0-9][a-z0-9_.-]{0,79}$/.test(stageService)
  )
    return null;

  const id = Number(runId);

  async function readRun() {
    const row = object(await forge.actionRun(repository, runId));
    const repo = object(row?.repository);
    const actor = object(row?.trigger_user);
    const created = timestamp(row?.created);
    const stopped = timestamp(row?.stopped);
    const updated = timestamp(row?.updated);
    const time = now();
    if (
      row?.id !== id ||
      row.workflow_id !== 'hotfix-stage-anchor.yaml' ||
      row.event !== 'workflow_dispatch' ||
      row.trigger_event !== 'workflow_dispatch' ||
      row.prettyref !== 'master' ||
      row.is_ref_deleted !== false ||
      row.is_fork_pull_request !== false ||
      row.status !== 'success' ||
      !oid(row.commit_sha) ||
      !trustedWorkflowCommit(row.commit_sha) ||
      !positive(repo?.id) ||
      typeof repo.full_name !== 'string' ||
      repo.full_name.toLowerCase() !== repository ||
      !positive(actor?.id) ||
      actor.login !== stageService ||
      !(created <= stopped && stopped <= updated && updated <= time && time - stopped <= maxAgeMs) ||
      typeof row.event_payload !== 'string' ||
      row.event_payload.length > 32_768
    )
      return null;
    const payload = object(JSON.parse(row.event_payload));
    const args = object(payload?.inputs);
    const sender = object(payload?.sender);
    const nativeRepo = object(payload?.repository);
    if (
      !args ||
      Object.keys(args).length !== 2 ||
      typeof args.receipt !== 'string' ||
      typeof args.receipt_digest !== 'string' ||
      row.title !== 'ForgeHands hotfix stage ' + args.receipt_digest ||
      sender?.id !== actor.id ||
      sender?.login !== stageService ||
      nativeRepo?.id !== repo.id
    )
      return null;
    const receipt = decodeHotfixStageDispatch(args.receipt, args.receipt_digest);
    if (
      !receipt ||
      receipt.binding.repository !== repository ||
      receipt.pullNumber !== pullNumber ||
      receipt.reviewedSha !== reviewedSha
    )
      return null;
    return {
      receipt,
      stageSha: row.commit_sha,
      repoId: repo.id,
      actorId: actor.id,
      created,
      stopped,
      updated,
      digest: args.receipt_digest,
    };
  }

  try {
    const first = await readRun();
    if (!first) return null;
    const list = await forge.actionRunJobs(repository, runId);
    const job = Array.isArray(list) && list.length === 1 ? object(list[0]) : null;
    if (
      !positive(job?.id) ||
      job.repo_id !== first.repoId ||
      job.run_id !== id ||
      job.handle !== 'attest' ||
      job.name !== 'Verify the staged hotfix' ||
      job.attempt !== 1 ||
      job.status !== 'success'
    )
      return null;
    const last = await readRun();
    if (!last || JSON.stringify(first) !== JSON.stringify(last)) return null;
    return { receipt: last.receipt, completionTime: last.stopped } as const;
  } catch {
    return null;
  }
}
