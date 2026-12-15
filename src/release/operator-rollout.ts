import { readCappedBody } from '../forge/knowledge.ts';
import { decodeRecord } from '../utils/decoder.ts';

const maxAgeMs = 24 * 60 * 60 * 1000;
const issued = new WeakSet<object>();
const object = (value: unknown) => {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : null;
};
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const commit = (value: string) => /^[0-9a-f]{40}$/.test(value) && /[1-9a-f]/.test(value);
const timestamp = (value: unknown) => (typeof value === 'string' ? Date.parse(value) : NaN);

/** The released repository, which the confirmation and its run must belong to. */
type Candidate = { repository: string; tag: string; commitSha: string; digest: string };

export function rcRolloutConfirmationTitle(candidate: Candidate): string | null {
  const { tag, commitSha, digest } = candidate;
  if (
    !/^v(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})-rc\.[1-9][0-9]{0,8}$/.test(tag) ||
    !commit(commitSha) ||
    !/^sha256:[0-9a-f]{64}$/.test(digest)
  )
    return null;
  return 'Confirm RC rollout ' + tag + ' ' + commitSha + ' ' + digest;
}

export function isOperatorRolloutConfirmation(value: unknown, candidate: Candidate) {
  const row = object(value);
  return (
    !!row &&
    issued.has(row) &&
    row.repository === candidate.repository &&
    row.tag === candidate.tag &&
    row.commitSha === candidate.commitSha &&
    row.digest === candidate.digest
  );
}

/** Forgejo itself is the record of an authorized human's attestation. No user-supplied receipt is trusted. */
export async function readOperatorRolloutConfirmation(
  input: Candidate & {
    api: URL;
    /** The origin of the forge the confirmation must come from, e.g. https://forge.example. Any other origin is refused. */
    forgeOrigin: string;
    token: string;
    runId: string;
    operator: string;
    workflowSha: string;
  },
  send: typeof fetch = fetch,
  now = () => Date.now(),
) {
  const { api, forgeOrigin, token, runId, operator, workflowSha, tag, commitSha, digest, repository: project } = input;
  if (!/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(project)) return null;
  const title = rcRolloutConfirmationTitle(input);
  const number = Number(runId);
  if (
    !title ||
    !/^[1-9][0-9]{0,15}$/.test(runId) ||
    !positive(number) ||
    !/^[A-Za-z0-9_.-]{1,80}$/.test(operator) ||
    !commit(workflowSha) ||
    !token ||
    api.origin !== forgeOrigin ||
    api.pathname.toLowerCase() !== '/api/v1/repos/' + project + '/' ||
    api.username ||
    api.password ||
    api.search ||
    api.hash
  )
    return null;

  const get = async (path: string) => {
    const response = await send(new URL(path, api), {
      headers: { authorization: 'token ' + token },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const body = await readCappedBody(response, 256 * 1024);
    return body ? JSON.parse(new TextDecoder().decode(body)) : null;
  };
  const path = 'actions/runs/' + runId;
  const read = async () => {
    const row = object(await get(path));
    const repository = object(row?.repository);
    const actor = object(row?.trigger_user);
    const created = timestamp(row?.created);
    const stopped = timestamp(row?.stopped);
    const updated = timestamp(row?.updated);
    const current = now();
    if (
      row?.id !== number ||
      !positive(repository?.id) ||
      typeof repository.full_name !== 'string' ||
      repository.full_name.toLowerCase() !== project ||
      !positive(actor?.id) ||
      actor.login !== operator ||
      row.workflow_id !== 'rc-confirm-rollout.yaml' ||
      row.prettyref !== 'master' ||
      row.commit_sha !== workflowSha ||
      row.event !== 'workflow_dispatch' ||
      row.trigger_event !== 'workflow_dispatch' ||
      row.is_ref_deleted !== false ||
      row.is_fork_pull_request !== false ||
      row.status !== 'success' ||
      row.title !== title ||
      !(created <= stopped && stopped <= updated && updated <= current && current - created <= maxAgeMs)
    )
      return null;
    return { repositoryId: repository.id, actorId: actor.id, created, stopped, updated };
  };

  try {
    const first = await read();
    if (!first) return null;
    const jobs = await get(path + '/jobs');
    const only = Array.isArray(jobs) && jobs.length === 1 ? object(jobs[0]) : null;
    if (
      !positive(only?.id) ||
      only.repo_id !== first.repositoryId ||
      only.run_id !== number ||
      only.handle !== 'confirm' ||
      only.name !== 'Validate RC rollout confirmation' ||
      only.attempt !== 1 ||
      only.status !== 'success'
    )
      return null;
    const last = await read();
    if (!last || JSON.stringify(last) !== JSON.stringify(first)) return null;
    const proof = Object.freeze({
      repository: project,
      tag,
      commitSha,
      digest,
      runId: number,
      operator,
      confirmedAt: first.created,
    });
    issued.add(proof);
    return proof;
  } catch {
    return null;
  }
}
