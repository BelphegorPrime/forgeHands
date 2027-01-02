import { isDry } from '../dry.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { QueueEntry, QueueView } from '../types/queue.ts';
import type { DirectConfig, Job, Logger } from '../types.ts';
import { inheritedPriorities, priorityDetails } from './priority.ts';
import { isHeldRelease } from './release-admission.ts';
import type { Scheduler } from './scheduler.ts';
import { behindBlocked, blockedTickets } from './stuck.ts';
import { heldText } from './ticket-hold.ts';
import { localWaits } from './waits.ts';

// What the queue view reaches on the dispatcher, and nothing else: the dispatcher satisfies it structurally. The two scheduler calls read the
// scheduler member at call time, so that a test that replaces the scheduler's holdOf still changes the view.
interface QueueHost {
  config: DirectConfig;
  jobs: JobLedger;
  logger: Logger;
  scheduler: Pick<Scheduler, 'holdOf' | 'orderQueued'>;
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

// The text of a scheduler hold, as the queue shows it. The names are the reasons of the queue contract, so an operator can match them to the limits.
function holdText(hold: ReturnType<QueueHost['scheduler']['holdOf']>): string | null {
  switch (hold?.reason) {
    case 'clone_breaker':
      return 'clone breaker';
    case 'disk':
      return 'disk';
    case 'concurrency':
      switch (hold.scope) {
        case 'factory':
          return 'factory ' + hold.factory + ' concurrency limit';
        case 'tier':
          return 'tier limit (' + hold.tier + ')';
        case 'repository':
          return 'repository limit (factory profile)';
        default:
          return 'global limit';
      }
    case 'profile':
      return 'tier ' + hold.tier + ' not allowed by the factory profile';
    case 'quota':
      return 'quota (' + hold.tier + ')';
    case 'hourly':
      return hold.scope === 'factory' ? 'factory ' + hold.factory + ' starts per hour limit' : 'hourly limit';
    default:
      return null;
  }
}

// Why a job does not start now, checked in the order of the queue contract: the first reason that holds is shown. Null means it may start.
function reasonFor(host: QueueHost, job: Job, now: number, blockers: Map<string, number[]>): string | null {
  const repository = job.event.repository.full_name.toLowerCase();
  const hold = host.scheduler.holdOf(job, now, true);
  if (job.status === 'queued' && hold?.reason === 'control') {
    const control = host.jobs.meta.control;
    return ['global', 'repository:' + repository, 'route:' + job.label].some(
      (scope) => control?.[scope]?.action === 'pause',
    )
      ? 'paused by control API'
      : 'held by control API';
  }
  if (isHeldRelease(host.config, job)) {
    switch (job.legacyReleaseStop) {
      case 'unverified':
        return 'release held: request validation failed; operator review needed';
      case 'start_unconfirmed':
        return 'release held: start not confirmed; check isolated worker before requesting again';
      case 'draft_invalid':
        return 'release held: draft missing or invalid; operator review needed';
      case 'read_limit':
        return 'release held: read retry limit reached; operator review needed';
      case 'poll_limit':
        return 'release held: preparation did not finish in time; check isolated worker';
    }
    return job.legacyReleasePrepared ? 'release held: private draft ready for review' : 'release held';
  }
  // A waiting job shows what it waits for; the scheduler never starts it, so no hold is checked.
  if (job.status === 'waiting') {
    return (
      waitedFor(blockers.get(repository + '#' + job.event.issue.number), 'blocked pull request') ??
      waitedFor(localWaits(job), 'dependency') ??
      (job.waiting_for?.length ? 'dependency (repository not verified)' : null) ??
      waitedFor(job.waiting_for_files, 'same files as') ??
      (job.waiting_for_run ? 'CI result kept, waiting for the running agent' : null) ??
      'waiting for scheduler'
    );
  }
  return (
    holdText(hold) ??
    (job.held_by ? heldText(job.held_by) : null) ??
    (job.next_try && job.next_try > now ? 'retry at ' + new Date(job.next_try).toISOString() : null) ??
    (!host.config.routes.has(job.label) ? 'route unavailable' : null) ??
    (isDry(host.config, repository) ? 'dry run' : null)
  );
}

/** A read-only local scheduling snapshot, not a guarantee of later remote dependency or CI rechecks. */
export function buildQueue(host: QueueHost, repository: string, now: number): QueueView {
  const view: QueueView = { repository, running: [], startable: [], waiting: [] };
  if (!host.config.allowedRepos.has(repository)) return view;
  const snapshot = host.jobs.list().filter((job) => job.event.repository.full_name.toLowerCase() === repository);
  const blocked = blockedTickets(host.jobs.stuck);
  const blockers = blocked.size
    ? behindBlocked(
        snapshot.map((job) => (job.waiting_for ? { ...job, waiting_for: localWaits(job) } : job)),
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
      kind: isHeldRelease(host.config, job) ? 'release' : (host.config.routes.get(job.label)?.kind ?? 'issue'),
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
  view.startable = host.scheduler.orderQueued(candidates, now, inherit).map((job) => describe(job, null));
  return view;
}
