import type { Forge, PagedRead } from '../../types/forge.ts';
import { decodeRecord } from '../../utils/decoder.ts';

const validRepo = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/;
const validBranch = /^release\/(?:0|[1-9]\d{0,15})\.(?:0|[1-9]\d{0,15})$/;
const validSha = (value: string) => /^[a-f0-9]{40}$/.test(value) && /[1-9a-f]/.test(value);
const positive = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const pageSize = 100;
const runPageSize = 20;
const failure = () => new Error('hotfix_merge_checks_unverified');

function requireProof(condition: unknown): asserts condition {
  if (!condition) throw failure();
}

function object(value: unknown) {
  const decoded = decodeRecord(value);
  requireProof(decoded.ok);
  return decoded.value;
}

function name(value: unknown): value is string {
  return typeof value === 'string' && /^[\x20-\x7e]{1,128}$/.test(value) && value === value.trim();
}

function sameRepo(value: unknown, expected: string) {
  const actual = object(value).full_name;
  return typeof actual === 'string' && actual.toLowerCase() === expected;
}

// A list read that has a further page is not the whole inventory, so it proves nothing.
function whole(read: PagedRead): unknown {
  requireProof(!read.next);
  return read.body;
}

function page(rows: unknown, count: unknown, limit: number) {
  requireProof(Array.isArray(rows) && rows.length < limit && count === rows.length);
  return rows.map(object);
}

/** The forge reads the checks need from the source forge (Forgejo) and from the mirror (GitHub). A kind without them cannot prove anything. */
export type SourceReads = Required<Pick<Forge, 'commitStatusPage' | 'actionRunsOf' | 'actionRunJobList'>>;
export type MirrorReads = Required<Pick<Forge, 'actionRunsOf' | 'actionRunJobList'>>;

/**
 * Bind the check policy to a source forge, an independent mirror and the stable branch. The reads go through the forge instances, so no
 * path is built here; the proof of each answer stays here. No inferred check names or writes.
 */
export function createHotfixMergeChecks(
  binding: {
    origin: string;
    repository: string;
    forgejoWorkflowId: string;
    forgejoWorkflowName: string;
    forgejoJobs: readonly string[];
    mirror: string;
    githubWorkflowId: number;
    githubJobs: readonly string[];
    releaseBranch: string;
  },
  source: Partial<SourceReads>,
  mirrorForge: Partial<MirrorReads>,
) {
  const { repository, mirror, githubWorkflowId, releaseBranch } = binding;
  const origin = URL.parse(binding.origin);
  requireProof(
    origin?.protocol === 'https:' &&
      origin.pathname === '/' &&
      !origin.username &&
      !origin.password &&
      !origin.search &&
      !origin.hash &&
      validRepo.test(repository) &&
      validRepo.test(mirror) &&
      validBranch.test(releaseBranch) &&
      positive(githubWorkflowId) &&
      /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}\.ya?ml$/.test(binding.forgejoWorkflowId) &&
      name(binding.forgejoWorkflowName) &&
      binding.forgejoJobs.length > 0 &&
      binding.githubJobs.length > 0 &&
      binding.forgejoJobs.length + binding.githubJobs.length <= 16,
  );
  // A forge without the reads cannot be checked, so the checks are refused before any read.
  requireProof(source.commitStatusPage && source.actionRunsOf && source.actionRunJobList);
  requireProof(mirrorForge.actionRunsOf && mirrorForge.actionRunJobList);
  const sourceReads = source as SourceReads;
  const mirrorReads = mirrorForge as MirrorReads;

  const forgeNames = new Map<string, string>();
  const forgeWorkflow = binding.forgejoWorkflowId;
  for (const job of binding.forgejoJobs) {
    const context = binding.forgejoWorkflowName + ' / ' + job + ' (push)';
    requireProof(name(job) && name(context) && !forgeNames.has(context));
    forgeNames.set(context, job);
  }
  const githubNames = new Set<string>();
  for (const job of binding.githubJobs) {
    requireProof(name(job) && !githubNames.has(job));
    githubNames.add(job);
  }

  const required = [
    ...[...forgeNames.keys()].map((name) => ({ source: 'forgejo' as const, name })),
    ...[...githubNames].map((name) => ({ source: 'github-image' as const, name })),
  ];

  // A link to a job must point at this repository on this forge instance, not at some other host or path.
  function forgeLink(value: unknown, suffix: string) {
    if (typeof value !== 'string') return false;
    const link = URL.parse(value, origin!.origin);
    return (
      !!link &&
      link.origin === origin!.origin &&
      !link.username &&
      !link.password &&
      !link.search &&
      !link.hash &&
      link.pathname.toLowerCase() === '/' + repository + suffix
    );
  }

  async function forgeProof(commitSha: string) {
    const status = await sourceReads.commitStatusPage(repository, commitSha, 1, pageSize);
    const total = status.total;
    const result = object(whole(status));
    const repoId = object(result.repository).id;
    requireProof(
      result.sha === commitSha &&
        result.state === 'success' &&
        sameRepo(result.repository, repository) &&
        positive(repoId) &&
        total !== null &&
        /^\d+$/.test(total),
    );
    // Forgejo's JSON total_count counts the page; the response header counts the complete inventory.
    const rows = page(result.statuses, Number(total), pageSize);
    requireProof(result.total_count === rows.length);

    // Native Actions statuses have a virtual creator that v17's converter may omit.
    // Instead authenticate the exact native workflow run and its jobs with the repository API.
    const ref = 'refs/heads/' + releaseBranch;
    const readRun = async () => {
      const inventory = object(
        whole(
          await sourceReads.actionRunsOf(repository, {
            ref,
            headSha: commitSha,
            workflowId: forgeWorkflow,
            limit: runPageSize,
          }),
        ),
      );
      const [run, extra] = page(inventory.workflow_runs, inventory.total_count, runPageSize);
      requireProof(
        run &&
          !extra &&
          positive(run.id) &&
          positive(run.index_in_repo) &&
          sameRepo(run.repository, repository) &&
          object(run.repository).id === repoId &&
          run.workflow_id === forgeWorkflow &&
          run.event === 'push' &&
          run.trigger_event === 'push' &&
          run.prettyref === releaseBranch &&
          run.commit_sha === commitSha &&
          run.status === 'success' &&
          run.is_ref_deleted === false &&
          run.is_fork_pull_request === false &&
          typeof run.event_payload === 'string' &&
          typeof run.updated === 'string',
      );
      const event = object(JSON.parse(run.event_payload));
      requireProof(event.ref === ref && event.after === commitSha && object(event.head_commit).id === commitSha);
      return run;
    };
    const run = await readRun();
    // Forgejo v17 emits the full job list as a bare array, in job-ID order, without pagination.
    const rawJobs = whole(await sourceReads.actionRunJobList(repository, String(run.id)));
    requireProof(Array.isArray(rawJobs) && rawJobs.length < pageSize);
    const jobs = rawJobs.map(object);
    for (const [context, jobName] of forgeNames) {
      const matching = rows.filter((row) => row.context === context);
      const positions = jobs.flatMap((job, position) => (job.name === jobName ? [position] : []));
      requireProof(matching.length === 1 && positions.length === 1);
      const job = jobs[positions[0]];
      const row = matching[0];
      requireProof(
        row.status === 'success' &&
          positive(job.id) &&
          positive(job.attempt) &&
          job.repo_id === repoId &&
          job.run_id === run.id &&
          job.status === 'success',
      );
      const suffix = '/actions/runs/' + run.index_in_repo + '/jobs/' + positions[0];
      requireProof(forgeLink(row.target_url, suffix) && forgeLink(job.html_url, suffix + '/attempt/' + job.attempt));
    }
    const current = await readRun();
    requireProof(
      current.id === run.id && current.index_in_repo === run.index_in_repo && current.updated === run.updated,
    );
  }

  async function githubProof(commitSha: string) {
    const readRun = async () => {
      const listed = object(
        whole(
          await mirrorReads.actionRunsOf(mirror, {
            ref: 'refs/heads/' + releaseBranch,
            headSha: commitSha,
            workflowId: String(githubWorkflowId),
            limit: runPageSize,
          }),
        ),
      );
      const rows = page(listed.workflow_runs, listed.total_count, runPageSize);
      requireProof(rows.length === 1);
      const run = rows[0];
      requireProof(
        positive(run.id) &&
          positive(run.run_attempt) &&
          run.workflow_id === githubWorkflowId &&
          run.head_sha === commitSha &&
          run.head_branch === releaseBranch &&
          run.event === 'push' &&
          run.status === 'completed' &&
          run.conclusion === 'success' &&
          sameRepo(run.repository, mirror) &&
          sameRepo(run.head_repository, mirror),
      );
      return run;
    };
    const run = await readRun();
    const results = object(
      whole(await mirrorReads.actionRunJobList(mirror, String(run.id), run.run_attempt as number)),
    );
    const jobs = page(results.jobs, results.total_count, pageSize);
    for (const jobName of githubNames) {
      const matches = jobs.filter((job) => job.name === jobName);
      requireProof(matches.length === 1);
      const job = matches[0];
      requireProof(
        job.head_sha === commitSha &&
          job.status === 'completed' &&
          job.conclusion === 'success' &&
          (job.run_attempt === undefined || job.run_attempt === run.run_attempt) &&
          (job.run_id === undefined || job.run_id === run.id),
      );
    }
    // A rerun begun between the first inventory and the attempt's jobs must not inherit the old green result.
    const current = await readRun();
    requireProof(current.id === run.id && current.run_attempt === run.run_attempt);
  }

  return {
    required: required.map((check) => ({ ...check })),
    async readChecks(requested: string, commitSha: string) {
      try {
        requireProof(requested === repository && validSha(commitSha));
        await forgeProof(commitSha);
        await githubProof(commitSha);
        return required.map((check) => ({ ...check, commitSha, conclusion: 'success' as const }));
      } catch {
        // Transport and parser failures must not reveal credentials or turn into a successful empty inventory.
        throw failure();
      }
    },
  };
}
