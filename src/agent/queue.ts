import { isDry } from '../dry.ts';
import type { JobStore } from '../store/jobs.ts';
import type { QueueEntry, QueueView } from '../types/queue.ts';
import type { DirectConfig, Job, Logger } from '../types.ts';
import { inheritedPriorities, priorityDetails } from './priority.ts';
import type { Scheduler } from './scheduler.ts';
import { behindBlocked, blockedTickets } from './stuck.ts';

// What the queue view reaches on the dispatcher, and nothing else: the dispatcher satisfies it structurally. The two scheduler calls go through
// the dispatcher, not the scheduler, so that a test that swaps the dispatcher's holdOf still changes the view.
interface QueueHost {
  config: DirectConfig;
  jobs: JobStore;
  logger: Logger;
  holdOf: Scheduler['holdOf'];
  orderQueued: Scheduler['orderQueued'];
}

function waitedFor(issues: number[] | undefined, what: string): string | null {
  return issues?.length ? what + ' ' + issues.map((n) => '#' + n).join(', ') : null;
}

function safeUrl(link: string | null | undefined): string | null {
  if (!link) return null;
  const url = URL.parse(link);
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
  // Ticket links do not need query parameters/fragments; don't expose arbitrary ledger data.
  return url.origin + url.pathname;
}

function reasonFor(host: QueueHost, job: Job, now: number, blockers: Map<string, number[]>): string | null {
  const repository = job.event.repository.full_name.toLowerCase();
  const hold = host.holdOf(job, now, true);
  if (hold?.reason === 'control') {
    const control = host.jobs.meta.control;
    return ['global', 'repository:' + repository, 'route:' + job.label].some(
      (scope) => control?.[scope]?.action === 'pause',
    )
      ? 'paused by control API'
      : 'held by control API';
  }
  if (job.status === 'waiting') {
    return (
      waitedFor(blockers.get(repository + '#' + job.event.issue.number), 'waiting behind blocked ticket') ??
      waitedFor(
        job.waiting_for_local?.filter((number) => job.waiting_for?.includes(number)),
        'dependency',
      ) ??
      (job.waiting_for?.length ? 'dependency (repository not verified)' : null) ??
      waitedFor(job.waiting_for_files, 'same files as') ??
      (job.waiting_for_run ? 'waiting for earlier run' : 'waiting for scheduler')
    );
  }
  if (host.config.routes.get(job.label)?.kind === 'release') return 'release held';
  if (!host.config.routes.has(job.label)) return 'route unavailable';
  if (isDry(host.config, repository)) return 'dry run';
  if (job.next_try && job.next_try > now) return 'retry scheduled';
  switch (hold?.reason) {
    case 'clone_breaker':
      return 'clone breaker';
    case 'disk':
      return 'disk';
    case 'concurrency':
      return hold.scope === 'tier' ? 'tier limit' : 'global limit';
    case 'quota':
      return 'quota';
    case 'hourly':
      return 'hourly limit';
    default:
      return null;
  }
}

/** A read-only local scheduling snapshot, not a guarantee of later remote dependency or CI rechecks. */
export function buildQueue(host: QueueHost, repository: string, now: number): QueueView {
  const view: QueueView = { repository, running: [], startable: [], waiting: [] };
  if (!host.config.allowedRepos.has(repository)) return view;
  const snapshot = host.jobs.list().filter((job) => job.event.repository.full_name.toLowerCase() === repository);
  const blocked = blockedTickets(host.jobs.stuck);
  const blockers = blocked.size
    ? behindBlocked(
        snapshot.map((job) =>
          job.waiting_for
            ? { ...job, waiting_for: job.waiting_for_local?.filter((number) => job.waiting_for?.includes(number)) }
            : job,
        ),
        blocked,
      )
    : new Map<string, number[]>();
  const inherit = inheritedPriorities(host, now, false);
  const candidates: Job[] = [];
  const describe = (job: Job, reason: string | null): QueueEntry => {
    const issue = job.event.issue;
    const source = priorityDetails(job, host, now);
    const inherited = inherit.get(repository + '#' + issue.number) ?? -Infinity;
    return {
      issue: issue.number,
      title: issue.title || 'Ticket #' + issue.number,
      url: safeUrl(issue.html_url),
      kind: host.config.routes.get(job.label)?.kind ?? 'issue',
      priority: Math.max(source.value, inherited),
      priority_source: inherited > source.value ? null : source.label,
      root: job.root ?? issue.number,
      queued_since: new Date(job.created).toISOString(),
      reason,
    };
  };
  for (const job of snapshot) {
    if (job.status === 'running') view.running.push(describe(job, null));
    else if (job.status === 'waiting' || job.status === 'queued') {
      const reason = reasonFor(host, job, now, blockers);
      if (reason) view.waiting.push(describe(job, reason));
      else candidates.push(job);
    }
  }
  view.startable = host.orderQueued(candidates, now, inherit).map((job) => describe(job, null));
  return view;
}
