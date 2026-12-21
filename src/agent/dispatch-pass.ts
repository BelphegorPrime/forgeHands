import type { Forge } from '../forge/index.ts';
import { isReleasePlanAgentJob } from '../release/plan-agent.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { DirectConfig, Job, Logger } from '../types.ts';
import type { BranchRefresher } from './branch-refresh.ts';
import type { CloneBreaker } from './clone-breaker.ts';
import { expireControlLimits } from './control-limits.ts';
import type { DecisionWorkflow } from './decision-workflow.ts';
import type { EpicGaps } from './epic-gaps.ts';
import type { IdleReporter } from './idle.ts';
import type { Merger } from './merge.ts';
import type { ProviderBlocks } from './provider-blocks.ts';
import type { ProviderBreaker } from './provider-breaker.ts';
import type { Reminder } from './remind.ts';
import type { RevertKeeper } from './revert-keeper.ts';
import type { RunHistory } from './run-history.ts';
import type { RunLifecycle } from './run-lifecycle.ts';
import type { ScopeRouting } from './scope-routing.ts';
import type { Scheduler } from './scheduler.ts';
import type { BranchCleanup } from './branch-cleanup.ts';
import type { TicketCleanup } from './ticket-cleanup.ts';
import type { WaitKeeper } from './wait-keeper.ts';
import type { Workspace } from './workspace.ts';

/** Marks a start that is already inside the dispatch lock (see Dispatcher.startJob). */
export const DISPATCH_LOCK_HELD = Symbol('dispatch lock held');

/** What one pass of the loop needs from the dispatcher, read at call time (see ./push-review.ts). */
export interface DispatchPassHost {
  readonly config: DirectConfig;
  readonly forge: Forge;
  readonly jobs: JobLedger;
  readonly logger: Logger;
  readonly now: () => number;
  readonly providerBreaker: ProviderBreaker;
  readonly cloneBreaker: CloneBreaker;
  readonly runHistory: RunHistory;
  readonly workspace: Workspace;
  readonly runLifecycle: RunLifecycle;
  readonly waitKeeper: WaitKeeper;
  readonly scheduler: Scheduler;
  readonly idleReporter: IdleReporter;
  readonly branchRefresher: BranchRefresher;
  readonly merger: Merger;
  readonly ticketCleanup: TicketCleanup;
  readonly branchCleanup: BranchCleanup;
  readonly epicGaps: EpicGaps;
  readonly providerBlocks: Pick<ProviderBlocks, 'sweep'>;
  readonly reminder: Reminder;
  readonly revertKeeper: RevertKeeper;
  readonly decisions: Pick<DecisionWorkflow, 'reconcile' | 'retryStartBlocker'>;
  readonly scopeRouting: Pick<ScopeRouting, 'reconcileScopeRequests'>;
  cloneBreakerHydrated: boolean;
  markStarted(now: number): void;
  startJob(job: Job, now: number, lock?: typeof DISPATCH_LOCK_HELD): ReturnType<Scheduler['startJob']>;
  sendDigest(now: number): Promise<boolean>;
}

/**
 * One pass of the dispatch loop: the running jobs are observed, the queued ones started, and the sweeps run in their fixed order. It is
 * the only place where that order is written down.
 */
export class DispatchPass {
  private readonly host: DispatchPassHost;

  constructor(host: DispatchPassHost) {
    this.host = host;
  }

  async run(): Promise<void> {
    await this.host.providerBreaker.advance();
    if (!this.host.cloneBreakerHydrated) {
      this.host.cloneBreakerHydrated = true;
      await this.host.cloneBreaker.hydrate();
    }
    let changed = false;
    const now = this.host.now();
    // Limits whose time is up go back to their defaults before anything else reads them (see ./control-limits.ts).
    await expireControlLimits(this.host.jobs, this.host.logger, now);
    if (this.host.config.runHistory) void this.host.runHistory.prune(now, this.host.config.runHistoryDays);
    // The disk guard is read first: a hold set here keeps the queued jobs waiting in the loop below.
    await this.host.workspace.poll();
    for (const job of this.host.jobs.list('running')) {
      if (await this.host.runLifecycle.observe(job, now)) changed = true;
    }
    for (const job of this.host.jobs.list('queued')) {
      if (isReleasePlanAgentJob(job) && !this.host.config.routes.has(job.label)) {
        Object.assign(job, { status: 'failed', result: 'release_plan_disabled', finished: now });
        changed = true;
      }
    }
    for (const job of this.host.jobs
      .list(true)
      .filter((entry) => entry.status === 'waiting' && entry.waiting_for_run)) {
      if (await this.host.scheduler.releaseDeferred(job, now)) changed = true;
    }
    // Expiry and the queueing of confirmed retries run before the queued jobs start, so a retry starts in the same pass.
    await this.host.decisions.reconcile();
    // A pending scope request gets its one approval run here, so that the run starts in this pass (see ./scope-routing.ts).
    await this.host.scopeRouting.reconcileScopeRequests();
    this.host.waitKeeper.depReads = 0;
    await this.host.waitKeeper.reconcileCachedSelfWaits();
    if (await this.host.waitKeeper.breakWaitCycles()) changed = true;
    if (await this.host.waitKeeper.refreshLocalPriorityWaits()) changed = true;
    // Each queued job is tried at most once per pass; what to try next is decided by pickNext.
    const tried = new Set<string>();
    let started = 0;
    for (;;) {
      const job = this.host.scheduler.pickNext(now, tried);
      if (!job) break;
      tried.add(job.id);
      // A queued retry is checked against the live forge before it starts; a refused one waits, and the other candidates still start.
      const retryBlocker = await this.host.decisions.retryStartBlocker(job);
      if (retryBlocker) {
        this.host.logger.error(job.key + ' waits: the retry of its decision is refused at start: ' + retryBlocker);
        continue;
      }
      if (await this.host.startJob(job, now, DISPATCH_LOCK_HELD)) changed = true;
      if (job.started === now) started += 1;
    }
    if (started) this.host.markStarted(now);
    this.host.idleReporter.reportIdle(now, started);
    this.host.idleReporter.checkStall(now);
    await this.host.idleReporter.checkIdleAlert(now, started);
    if (await this.host.branchRefresher.refreshMoved(now)) changed = true;
    // Two-key merges on hold (TWO_KEYS_HOLD_MINUTES): the due ones are looked at, the merge comes when the hold has ended.
    if (await this.host.merger.recheckHolds()) changed = true;
    if (await this.host.ticketCleanup.archiveOld(now)) changed = true;
    if (await this.host.ticketCleanup.deleteOld(now)) changed = true;
    if (await this.host.ticketCleanup.sweepClosed(now)) changed = true;
    await this.host.branchCleanup.sweep(now);
    if (await this.host.epicGaps.sweep(now)) changed = true;
    // A provider block whose tier has recovered goes back to the queue (see provider-blocks.ts).
    if (await this.host.providerBlocks.sweep()) changed = true;
    if (await this.host.reminder.run(now)) changed = true;
    if (await this.host.sendDigest(now)) changed = true;
    if (await this.host.revertKeeper.checkRevertRate(now)) changed = true;
    if (await this.host.revertKeeper.checkReruns(now)) changed = true;
    if (changed) await this.host.jobs.persist(this.host.now());
  }
}
