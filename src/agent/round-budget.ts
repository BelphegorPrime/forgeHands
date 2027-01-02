import type { JobStore } from '../store/jobs.ts';
import type { DirectConfig, ForgeEvent, Job, Route, RouteKind } from '../types.ts';
import type { ProviderBreaker } from './provider-breaker.ts';
import { roundsWithin, routeWithin } from './factory-routes.ts';
import { isUnstartedDependencyWait, ROUND_KINDS } from './run-states.ts';
import type { Scheduler } from './scheduler.ts';

/** What the round budget and the route choice need from the dispatcher, read at call time (see ./push-review.ts). */
export interface RoundBudgetHost {
  readonly config: DirectConfig;
  readonly jobs: Pick<JobStore, 'list'>;
  readonly scheduler: Scheduler;
  readonly providerBreaker: ProviderBreaker;
  issueKey(event: ForgeEvent): string;
  route(label: string): Route;
}

/**
 * How many rounds a ticket has spent (MAX_ROUNDS, CONFLICT_ROUNDS, BOT_FIX_ROUNDS), and which route a job starts with: the escalation
 * target, or a fallback while the tier is on a quota or provider hold. Both read only the ledger and the settings.
 */
export class RoundBudget {
  private readonly host: RoundBudgetHost;

  constructor(host: RoundBudgetHost) {
    this.host = host;
  }

  // Follow-up rounds allowed on the work of this event: MAX_ROUNDS per issue, BOT_FIX_ROUNDS per bot pull request, or the lower number of
  // the repository's factory profile.
  roundLimit(event: ForgeEvent): number {
    const { config } = this.host;
    return roundsWithin(config, event.repository.full_name, event.bot ? config.botFixRounds : config.maxRounds);
  }

  limitFor(event: ForgeEvent, kind: RouteKind | undefined): number {
    return kind === 'conflict' ? this.host.config.conflictRounds : this.roundLimit(event);
  }

  usedFor(event: ForgeEvent, kind: RouteKind | undefined): number {
    return kind === 'conflict' ? this.conflictRoundsOf(event) : this.rounds(event);
  }

  parallelReview(job: Job, event: ForgeEvent): boolean {
    return (
      this.host.config.routes.get(job.label)?.kind === 'ci_success' &&
      this.host.config.routes.get(event.label ?? '')?.kind === 'ci_success' &&
      !!event.ci &&
      job.event.ci?.commit_sha === event.ci.commit_sha
    );
  }

  rounds(event: ForgeEvent): number {
    return this.countRounds(event, false);
  }

  conflictRoundsOf(event: ForgeEvent): number {
    return this.countRounds(event, true);
  }

  private countRounds(event: ForgeEvent, conflict: boolean): number {
    const base = this.host.issueKey(event) + ':';
    return this.host.jobs.list().filter((job) => job.key.startsWith(base) && this.countsForBudget(job, conflict))
      .length;
  }

  roundKindOf(job: Job): RouteKind | undefined {
    return this.host.config.routes.get(job.label)?.kind;
  }

  // A failure escalation (stage B) is an extra try on the same commit and does not spend either budget.
  countsAsRound(job: Job): boolean {
    return (
      ROUND_KINDS.has(this.roundKindOf(job)) &&
      !job.round_reset &&
      !job.failure_escalation &&
      !job.round_without_commit &&
      !job.scopeHandback
    );
  }

  private countsForBudget(job: Job, conflict: boolean): boolean {
    return (
      this.countsAsRound(job) &&
      (this.roundKindOf(job) === 'conflict') === conflict &&
      !!(job.started || job.status === 'queued' || job.status === 'running')
    );
  }

  // The round this job is: the rounds of its issue that come before it in the ledger (oldest first), plus itself. Only the ledger is read, so it is the same before
  // and after the start. A round whose route has "escalate_to" runs with the profile and tier of that route from ESCALATE_FROM_ROUND on.
  escalationTarget(job: Job): Route | undefined {
    const own = routeWithin(this.host.config, job.event.repository.full_name, this.host.config.routes.get(job.label));
    if (!own?.escalateTo) return undefined;
    const target = this.host.config.routes.get(own.escalateTo);
    // An issue run is escalated only by checkDelivery (no delivery twice): from then on the job is `escalated` and runs on the target.
    if (!job.event.pull_request) return own.kind === 'issue' && job.escalated ? target : undefined;
    if (!ROUND_KINDS.has(own.kind)) return undefined;
    if (job.escalated) return target;
    const base = this.host.issueKey(job.event) + ':';
    const all = this.host.jobs.list();
    const before = all
      .slice(0, all.indexOf(job))
      .filter((other) => other.key.startsWith(base) && this.countsForBudget(other, own.kind === 'conflict')).length;
    // With fewer rounds the last one is still the one that escalates. Conflict rounds have their own number, which a profile does not change.
    const from = this.host.config.escalateFromRound;
    const escalateFrom =
      own.kind === 'conflict' ? from : roundsWithin(this.host.config, job.event.repository.full_name, from);
    return before + 1 >= escalateFrom ? target : undefined;
  }

  // The tier a job runs in (or will run in): the one of the escalation target for an escalated round.
  tierOf(job: Job): string | undefined {
    if (job.fell_back) return this.host.config.routes.get(job.fell_back)?.tier;
    return (this.escalationTarget(job) ?? this.host.config.routes.get(job.label))?.tier;
  }

  // Whether another job of the issue keeps a CI outcome back (see releaseDeferred): an agent that works or is about to work on it will push
  // again. A kept outcome, a review that may run beside it and a job that never started because it waits on open dependencies do not:
  // such a job may wait for a ticket that only closes after this pull request is reviewed.
  holdsCiOutcome(job: Job, event: ForgeEvent): boolean {
    return !job.waiting_for_run && !this.parallelReview(job, event) && !isUnstartedDependencyWait(job);
  }

  // The route a job starts with: the escalation target or its own route; when the tier of that is on a quota hold and the route has a
  // "fallback_to" whose tier is free, the fallback route (profile and tier; the limits, branch, kind and prompt stay those of the own route).
  effectiveRoute(job: Job, now: number): { route: Route; fellBack?: string; providerFallback?: boolean } {
    const base = routeWithin(
      this.host.config,
      job.event.repository.full_name,
      this.escalationTarget(job) ?? this.host.route(job.label),
    );
    const breakerHeld = !this.host.providerBreaker.canStart(base.tier);
    if (base.fallbackTo && (breakerHeld || (this.host.scheduler.cooldowns.get(base.tier) || 0) > now)) {
      const fallback = this.host.config.routes.get(base.fallbackTo);
      if (
        fallback &&
        this.host.providerBreaker.canStart(fallback.tier) &&
        (this.host.scheduler.cooldowns.get(fallback.tier) || 0) <= now
      ) {
        const providerFallback = breakerHeld || this.host.scheduler.providerHoldActive(base.tier, now);
        return providerFallback
          ? { route: fallback, fellBack: base.fallbackTo, providerFallback }
          : { route: fallback, fellBack: base.fallbackTo };
      }
    }
    return { route: base };
  }
}
