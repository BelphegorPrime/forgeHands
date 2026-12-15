import { isDry } from '../dry.ts';
import { forgeTraits } from '../forge/traits.ts';
import type { Forge, Issue } from '../types/forge.ts';
import { planHeldHotfix } from '../release/hotfix/preflight.ts';
import { hotfixWorkerEvent, readHotfixWorker } from '../release/hotfix/worker.ts';
import { ACTIVE_STATUSES } from './run-states.ts';
import type { DirectConfig, ForgeEvent, Logger, ReleaseAuthorization } from '../types.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { ReleasePlanHost } from '../release/plan-agent.ts';
import { addReleasePlanAgentJob } from '../release/plan-agent.ts';
import { denyRelease, isHeldRelease, releaseDecision } from './release-admission.ts';

// The release and hotfix entries of the dispatcher, as functions over a narrow host. The dispatcher keeps its methods and delegates here,
// so the webhook and HTTP callers do not change. The admitted release events are shared with enqueueOne through `admittedReleases`.

// Admitted release events and their authorization, read when the event is queued (see enqueueOne in the dispatcher).
export const admittedReleases = new WeakMap<ForgeEvent, ReleaseAuthorization>();

export interface ReleaseFlowHost extends ReleasePlanHost {
  forge: Forge;
  config: DirectConfig;
  jobs: JobLedger;
  logger: Logger;
  now: () => number;
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
  enqueueOne(event: ForgeEvent, options?: { wake?: boolean }): Promise<{ status: string }>;
  issueKey(event: ForgeEvent): string;
  isPlannerLabel(label: string): boolean;
  tick(): Promise<void>;
}

/** Internal handoff for a trusted release-evidence adapter. This is not a webhook route and does not start a worker. */
export async function stageHeldHotfix(
  host: ReleaseFlowHost,
  input: Pick<Parameters<typeof planHeldHotfix>[0], 'repository' | 'issue' | 'commentId' | 'evidence'>,
  label: string,
) {
  return host.exclusive(async () => {
    const config = host.config;
    const { repository, issue, commentId } = input;
    // The hotfix flow is Forgejo-only (FORGEJO_RELEASE_*): it reads Forgejo's native reviews and statuses, so it is not asked of a capability.
    if (
      config.forge !== 'forgejo' ||
      !config.forgeAccess ||
      !config.humanLogin ||
      config.hotfixHoldFrom == null ||
      !config.allowedRepos.has(repository) ||
      ![...config.releaseRepos.keys()].some((name) => name.toLowerCase() === repository) ||
      config.routes.get(label)?.kind !== 'issue' ||
      host.isPlannerLabel(label) ||
      config.epicLabels.has(label) ||
      (config.allowedSenders !== null && !config.allowedSenders.has(config.humanLogin.toLowerCase()))
    )
      return { status: 'ignored' } as const;

    const plan = await planHeldHotfix({
      ...input,
      holdsDirectory: config.dataFile + '.hotfix-holds',
      humanLogin: config.humanLogin,
      enabledFrom: config.hotfixHoldFrom,
      now: host.now(),
    });
    const binding = plan.status === 'planned' ? readHotfixWorker(plan) : null;
    if (!binding || plan.status !== 'planned') return { status: 'unverified' } as const;
    if (plan.createBranch) return { status: 'needs_release_branch' } as const;

    let current: Issue;
    let defaultBranch: string;
    try {
      const [ticket, repo, tip] = await Promise.all([
        host.forge.getIssue(repository, issue),
        host.forge.getRepository?.(repository),
        host.forge.branchTip(repository, binding.branch),
      ]);
      if (
        ticket?.number !== issue ||
        ticket.state !== 'open' ||
        ticket.pull_request != null ||
        !Array.isArray(ticket.labels) ||
        ticket.labels.some((entry) =>
          [config.holdLabel, config.blockedLabel, config.operatorLabel].includes(entry?.name),
        ) ||
        !repo?.default_branch ||
        repo.default_branch === binding.branch ||
        tip !== binding.baseSha
      )
        return { status: 'unverified' } as const;
      current = ticket;
      defaultBranch = repo.default_branch;
    } catch {
      return { status: 'unverified' } as const;
    }

    if (isDry(config, repository)) return { status: 'dry_run' } as const;
    const key = repository + '#' + issue + ':' + label;
    // The stage of a comment is a ledger fact: it still holds after the job has left the ledger or the process restarted.
    const stageKey = repository + '#' + commentId;
    if (
      host.jobs.meta.hotfix_stages?.[stageKey] ||
      host.jobs
        .list()
        .some(
          (job) =>
            (job.hotfixWorker?.repository === repository && job.hotfixWorker.commentId === commentId) ||
            (ACTIVE_STATUSES.has(job.status) &&
              job.event.repository.full_name.toLowerCase() === repository &&
              job.event.issue.number === issue),
        )
    )
      return { status: 'duplicate' } as const;

    const job = host.jobs.add({
      key,
      label,
      hotfixWorker: binding,
      status: 'queued',
      created: host.now(),
      event: {
        type: hotfixWorkerEvent,
        source: 'forgejo',
        label,
        repository: {
          full_name: repository,
          clone_url: forgeTraits(config).cloneUrl(config.forgeAccess.url, repository),
          default_branch: defaultBranch,
          html_url: null,
        },
        sender: { login: binding.authorizedBy },
        issue: {
          number: issue,
          title: current.title ?? '',
          body: current.body ?? '',
          comments: current.comments ?? 0,
          html_url: current.html_url ?? null,
          labels: current.labels!.map((entry) => entry.name),
        },
      },
    });
    try {
      // One write holds the job and its stage; a failed write removes the job again.
      await host.jobs.commitMeta(
        'hotfix_stages',
        (draft) => ({ ...draft, [stageKey]: { jobId: job.id, at: host.now() } }),
        host.now(),
      );
    } catch (error) {
      host.jobs.remove(job.id);
      throw error;
    }
    return { status: 'staged' } as const;
  });
}

// Only the authenticated webhook boundary may call this entry. Admission does not start a conversation.
export async function enqueueRelease(
  host: ReleaseFlowHost,
  event: ForgeEvent,
  evidence: ReleaseAuthorization,
  recordDenial?: () => Promise<void>,
): Promise<{ status: string }> {
  if (
    event.type !== 'issues.labeled' ||
    event.pull_request ||
    event.ci ||
    event.bot ||
    event.native_label_added !== evidence.label ||
    event.label !== evidence.label ||
    evidence.repository !== event.repository.full_name ||
    evidence.issue !== event.issue.number ||
    !Number.isSafeInteger(evidence.issue) ||
    evidence.issue < 1 ||
    !evidence.login ||
    typeof event.sender?.login !== 'string' ||
    evidence.login !== event.sender.login.toLowerCase() ||
    !evidence.deliveryId.trim()
  )
    return { status: 'release_not_confirmed' };

  // Do not carry extra or subsequently changed fields from the caller into the ledger.
  const { repository, issue, label, login, deliveryId } = evidence;
  const authorization = { repository, issue, label, login, deliveryId };
  const { native_label_added: _proof, ...copy } = event;
  return host.exclusive(async () => {
    const decision = releaseDecision(host.config, authorization);
    if (decision === 'ignore') return { status: 'release_ignored' };
    if (decision === 'unauthorized') {
      await recordDenial?.();
      await denyRelease(host, authorization);
      return { status: 'release_denied' };
    }

    // Check and persist under the same lock, including concurrent deliveries claiming different issue keys.
    if (
      host.jobs
        .list()
        .some(
          ({ releaseAuthorization: stored }) =>
            stored?.deliveryId === deliveryId && stored.repository.toLowerCase() === repository.toLowerCase(),
        )
    )
      return { status: 'release_replay' };
    if (host.jobs.activeByKey(host.issueKey(copy) + ':' + label)) return { status: 'duplicate_job' };
    const repo = repository.toLowerCase();
    if (
      host.jobs
        .list(true)
        .some((job) => job.event.repository.full_name.toLowerCase() === repo && isHeldRelease(host.config, job))
    )
      return { status: 'release_repository_busy' };

    admittedReleases.set(copy, authorization);
    try {
      return await host.enqueueOne(copy, { wake: false });
    } finally {
      admittedReleases.delete(copy);
    }
  });
}

export async function enqueueReleasePlanAgent(host: ReleaseFlowHost, repository: string, issue: number) {
  const status = await host.exclusive(async () => {
    const queued = addReleasePlanAgentJob(host, repository, issue);
    if (queued.status !== 'queued') return queued.status;
    try {
      await host.jobs.persist(host.now());
    } catch (error) {
      host.jobs.remove(queued.job.id);
      throw error;
    }
    return queued.status;
  });
  if (status === 'queued') host.tick().catch(() => host.logger.error('Release plan dispatch failed'));
  return status;
}
