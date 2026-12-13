import { readCappedBody } from '../../forge/knowledge.ts';
import { decodeRecord } from '../../utils/decoder.ts';
import { readHotfixWorker } from '../hotfix-worker.ts';
import { nativeHotfixStageRunId } from './stage-native.ts';

const project = 'marcel/forgehands';
const origin = 'https://git.szb.marcel.codes';
const workflow = 'hotfix-publish.yaml';
const ttlMs = 15 * 60_000;
const oid = (value: string) => /^[0-9a-f]{40}$/.test(value) && /[1-9a-f]/.test(value);
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const record = (value: unknown) => {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : null;
};
const timestamp = (value: unknown) => (typeof value === 'string' ? Date.parse(value) : NaN);

type Selection = {
  pullNumber: number;
  headSha: string;
  mergeSha: string;
  tag: string;
};

export function hotfixApprovalTitle(selection: Selection): string | null {
  const { pullNumber, headSha, mergeSha, tag } = selection;
  if (
    !positive(pullNumber) ||
    !oid(headSha) ||
    !oid(mergeSha) ||
    !/^v(?:0|[1-9]\d{0,15})\.(?:0|[1-9]\d{0,15})\.(?:0|[1-9]\d{0,15})$/.test(tag)
  )
    return null;
  return 'Publish hotfix #' + pullNumber + ' ' + headSha + ' ' + mergeSha + ' ' + tag;
}

/** An active native dispatch proves operator consent; candidate identity still comes from separately trusted stage evidence. */
export async function readHotfixOperatorApproval(
  input: Selection & {
    binding: unknown;
    fixSha: string;
    publishedBaseSha: string;
    workflowSha: string;
    operator: string;
    runId: string;
    token: string;
    enabled: boolean;
    stage?: { runId: string; completionTime: number };
  },
  send: typeof fetch = fetch,
  now = () => Date.now(),
) {
  const { runId, workflowSha, operator, token, pullNumber, headSha, mergeSha, tag, fixSha, publishedBaseSha } = input;
  const binding = readHotfixWorker(input.binding);
  const title = hotfixApprovalTitle(input);
  const stage = input.stage;
  const id = Number(runId);
  if (
    input.enabled !== true ||
    !title ||
    (stage !== undefined && (!nativeHotfixStageRunId(stage.runId) || !positive(stage.completionTime))) ||
    binding?.repository !== project ||
    tag !== 'v' + binding.nextVersion ||
    !oid(fixSha) ||
    !oid(publishedBaseSha) ||
    !oid(workflowSha) ||
    !/^[1-9][0-9]{0,15}$/.test(runId) ||
    !positive(id) ||
    !/^[a-z0-9][a-z0-9_.-]{0,79}$/.test(operator) ||
    !/^[\x21-\x7e]{1,512}$/.test(token)
  )
    return null;
  const api = new URL('/api/v1/repos/' + project + '/actions/runs/' + runId, origin);
  const fetchObject = async (url: URL) => {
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
  };
  function matchesInputs(value: unknown) {
    if (typeof value !== 'string' || value.length > 64 * 1024) return false;
    const payload = record(JSON.parse(value));
    const args = record(payload?.inputs);
    return (
      !!args &&
      Object.keys(args).length === (stage ? 6 : 5) &&
      (stage === undefined || args.stage_run_id === stage.runId) &&
      args.pull_request === String(pullNumber) &&
      args.reviewed_sha === headSha &&
      args.merge_sha === mergeSha &&
      args.confirm_tag === tag &&
      args.confirm_publish === 'true'
    );
  }

  async function readRun() {
    const run = record(await fetchObject(api));
    const repo = record(run?.repository);
    const actor = record(run?.trigger_user);
    const created = timestamp(run?.created);
    const updated = timestamp(run?.updated);
    const time = now();
    if (
      run?.id !== id ||
      run.workflow_id !== workflow ||
      run.event !== 'workflow_dispatch' ||
      run.trigger_event !== 'workflow_dispatch' ||
      run.prettyref !== 'master' ||
      run.commit_sha !== workflowSha ||
      run.is_ref_deleted !== false ||
      run.is_fork_pull_request !== false ||
      run.status !== 'running' ||
      run.title !== title ||
      !matchesInputs(run.event_payload) ||
      !positive(repo?.id) ||
      typeof repo.full_name !== 'string' ||
      repo.full_name.toLowerCase() !== project ||
      !positive(actor?.id) ||
      actor.login !== operator ||
      (stage !== undefined && created < stage.completionTime) ||
      !(created <= updated && updated <= time && time - created <= ttlMs)
    )
      return null;
    return { repoId: repo.id, actorId: actor.id, created, updated };
  }

  try {
    const first = await readRun();
    if (!first) return null;
    const jobs = await fetchObject(new URL(api.href + '/jobs'));
    const job = Array.isArray(jobs) && jobs.length === 1 ? record(jobs[0]) : null;
    if (
      !positive(job?.id) ||
      job.repo_id !== first.repoId ||
      job.run_id !== id ||
      job.handle !== 'publish' ||
      job.name !== 'Publish approved hotfix' ||
      job.attempt !== 1 ||
      job.status !== 'running'
    )
      return null;
    const last = await readRun();
    if (!last || JSON.stringify(last) !== JSON.stringify(first)) return null;
    return Object.freeze({
      confirmed: true,
      confirmedBy: operator,
      repository: project,
      issue: binding.issue,
      commentId: binding.commentId,
      releaseBranch: binding.branch,
      releaseBaseSha: binding.baseSha,
      pullNumber,
      headSha,
      mergeSha,
      tag,
      fixSha,
      publishedBaseSha,
      runId: id,
    });
  } catch {
    return null;
  }
}
