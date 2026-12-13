import { readCappedBody } from '../forge/knowledge.ts';
import { decodeRecord } from '../utils/decoder.ts';
import { decodeHotfixStageDispatch } from './hotfix-stage-receipt.ts';

const origin = 'https://git.szb.marcel.codes';
const project = 'marcel/forgehands';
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
    runId: string;
    pullNumber: number;
    reviewedSha: string;
    stageService: string;
    token: string;
    /** Must be supplied by the protected runner against its trusted master history, not by dispatch inputs. */
    trustedWorkflowCommit(sha: string): boolean;
  },
  send: typeof fetch = fetch,
  now = () => Date.now(),
) {
  const { runId, pullNumber, reviewedSha, stageService, token, trustedWorkflowCommit } = input;
  if (
    !nativeHotfixStageRunId(runId) ||
    !positive(pullNumber) ||
    !oid(reviewedSha) ||
    !/^[a-z0-9][a-z0-9_.-]{0,79}$/.test(stageService) ||
    !/^[\x21-\x7e]{1,512}$/.test(token)
  )
    return null;

  const id = Number(runId);
  const api = new URL('/api/v1/repos/' + project + '/actions/runs/' + runId, origin);
  async function get(url: URL) {
    const response = await send(url, {
      method: 'GET',
      redirect: 'error',
      headers: { authorization: 'token ' + token, accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const body = await readCappedBody(response, 256 * 1024);
    return body ? (JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown) : null;
  }

  async function readRun() {
    const row = object(await get(api));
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
      repo.full_name.toLowerCase() !== project ||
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
    if (!receipt || receipt.pullNumber !== pullNumber || receipt.reviewedSha !== reviewedSha) return null;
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
    const list = await get(new URL(api.href + '/jobs'));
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
