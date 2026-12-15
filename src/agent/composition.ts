import type { Dispatcher } from './dispatch.ts';
import { DeliveryCheck, type DeliveryCheckHost } from './delivery.ts';
import { Nudger } from './nudge.ts';
import { RevertKeeper } from './revert-keeper.ts';
import { BranchRefresher } from './branch-refresh.ts';
import { SecurityReview } from './security-review.ts';
import { WaitKeeper } from './wait-keeper.ts';
import { TicketCleanup } from './ticket-cleanup.ts';
import { IdleReporter } from './idle.ts';
import { RunWatcher, type RunWatcherHost } from './run-watcher.ts';
import { Scheduler, type SchedulerHost } from './scheduler.ts';
import { RunLifecycle } from './run-lifecycle.ts';
import type { ReleaseFlowHost } from './release-flow.ts';
import { pollReleasePlanAgent } from '../release/plan-agent.ts';

// The ports of the three collaborators that used to hold the whole dispatcher. Each getter and delegate reads the dispatcher at call
// time, so a replaced member is seen the same way it was before.
// The release flow reads the dispatcher through this port (see ./release-flow.ts): the same members, each read at call time.
export function releaseFlowPort(d: Dispatcher): ReleaseFlowHost {
  return {
    get config() {
      return d.config;
    },
    get jobs() {
      return d.jobs;
    },
    get logger() {
      return d.logger;
    },
    get now() {
      return d.now;
    },
    get forge() {
      return d.forge;
    },
    get scheduler() {
      return d.scheduler;
    },
    get cloneBreaker() {
      return d.cloneBreaker;
    },
    get providerBreaker() {
      return d.providerBreaker;
    },
    api: (method, path, body, repository, timeoutMs) => d.api(method, path, body, repository, timeoutMs),
    route: (label) => d.route(label),
    exclusive: (fn) => d.exclusive(fn),
    enqueueOne: (event, options) => d.enqueueOne(event, options),
    issueKey: (event) => d.issueKey(event),
    isPlannerLabel: (label) => d.isPlannerLabel(label),
    tick: () => d.tick(),
  };
}

export function runWatcherPort(d: Dispatcher): RunWatcherHost {
  return {
    get providerBlocks() {
      return d.providerBlocks;
    },
    get config() {
      return d.config;
    },
    get jobs() {
      return d.jobs;
    },
    get forge() {
      return d.forge;
    },
    get logger() {
      return d.logger;
    },
    get now() {
      return d.now;
    },
    get cooldowns() {
      return d.scheduler.cooldowns;
    },
    get runHistory() {
      return d.runHistory;
    },
    get providerBreaker() {
      return d.providerBreaker;
    },
    get scheduler() {
      return d.scheduler;
    },
    get branchRefresher() {
      return d.branchRefresher;
    },
    get deliveryCheck() {
      return d.deliveryCheck;
    },
    get epicGaps() {
      return d.epicGaps;
    },
    get inheritDeps() {
      return d.inheritDeps;
    },
    get nudger() {
      return d.nudger;
    },
    get securityReview() {
      return d.securityReview;
    },
    get waitKeeper() {
      return d.waitKeeper;
    },
    api: (...args) => d.api(...args),
    sendMessage: (...args) => d.sendMessage(...args),
    enqueue: (...args) => d.enqueue(...args),
    enqueueSameHeadReview: (...args) => d.enqueueSameHeadReview(...args),
    checkRoundsAfterRun: (...args) => d.checkRoundsAfterRun(...args),
    reportCloneFailure: (...args) => d.reportCloneFailure(...args),
    settleCloneTrial: (...args) => d.settleCloneTrial(...args),
    markForHuman: (...args) => d.markForHuman(...args),
    tell: (...args) => d.tell(...args),
    noteTicket: (...args) => d.noteTicket(...args),
    issueKey: (...args) => d.issueKey(...args),
    route: (...args) => d.route(...args),
    tierOf: (...args) => d.tierOf(...args),
    escalationTarget: (...args) => d.escalationTarget(...args),
    isPlannerLabel: (...args) => d.isPlannerLabel(...args),
    plannerWorkerLabel: (...args) => d.plannerWorkerLabel(...args),
    plannerReturnedToWorker: (...args) => d.plannerReturnedToWorker(...args),
  };
}

// The ports of the three collaborators that used to hold the whole dispatcher. Each getter and delegate reads the dispatcher at call
// time, so a replaced member is seen the same way it was before.
export function schedulerPort(d: Dispatcher): SchedulerHost {
  return {
    sendLegacyPreparation: (...args) => d.send(...args),
    get config() {
      return d.config;
    },
    get jobs() {
      return d.jobs;
    },
    get forge() {
      return d.forge;
    },
    get logger() {
      return d.logger;
    },
    get now() {
      return d.now;
    },
    get cloneBreaker() {
      return d.cloneBreaker;
    },
    get providerBreaker() {
      return d.providerBreaker;
    },
    get workspace() {
      return d.workspace;
    },
    get merger() {
      return d.merger;
    },
    get deliveryCheck() {
      return d.deliveryCheck;
    },
    get nudger() {
      return d.nudger;
    },
    get preflight() {
      return d.preflight;
    },
    get revertKeeper() {
      return d.revertKeeper;
    },
    get securityReview() {
      return d.securityReview;
    },
    get waitKeeper() {
      return d.waitKeeper;
    },
    get runHistory() {
      return d.runHistory;
    },
    get tracing() {
      return d.tracing;
    },
    takeJobOrigin: (...args) => d.takeJobOrigin(...args),
    api: (...args) => d.api(...args),
    abandonCloneTrial: (...args) => d.abandonCloneTrial(...args),
    admitCloneTrial: (...args) => d.admitCloneTrial(...args),
    confirmCloneTrial: (...args) => d.confirmCloneTrial(...args),
    commitGreen: (...args) => d.commitGreen(...args),
    commitRecovered: (...args) => d.commitRecovered(...args),
    effectiveRoute: (...args) => d.effectiveRoute(...args),
    escalationTarget: (...args) => d.escalationTarget(...args),
    forgeLoginForToken: (...args) => d.forgeLoginForToken(...args),
    holdsCiOutcome: (...args) => d.holdsCiOutcome(...args),
    isPlannerLabel: (...args) => d.isPlannerLabel(...args),
    isStale: (...args) => d.isStale(...args),
    limitFor: (...args) => d.limitFor(...args),
    openDependencies: (...args) => d.openDependencies(...args),
    roundsUsedUp: (...args) => d.roundsUsedUp(...args),
    route: (...args) => d.route(...args),
    sameHeadReviewEligible: (...args) => d.sameHeadReviewEligible(...args),
    secretValues: (...args) => d.secretValues(...args),
    tierOf: (...args) => d.tierOf(...args),
    usedFor: (...args) => d.usedFor(...args),
  };
}

// The ports of the three collaborators that used to hold the whole dispatcher. Each getter and delegate reads the dispatcher at call
// time, so a replaced member is seen the same way it was before.
export function deliveryCheckPort(d: Dispatcher): DeliveryCheckHost {
  return {
    get config() {
      return d.config;
    },
    get forge() {
      return d.forge;
    },
    get jobs() {
      return d.jobs;
    },
    get logger() {
      return d.logger;
    },
    get now() {
      return d.now;
    },
    get handback() {
      return d.handback;
    },
    get merger() {
      return d.merger;
    },
    get runWatcher() {
      return d.runWatcher;
    },
    forgeLoginForToken: (...args) => d.forgeLoginForToken(...args),
    isPlannerLabel: (...args) => d.isPlannerLabel(...args),
    markForHuman: (...args) => d.markForHuman(...args),
    operatorDependencies: (...args) => d.operatorDependencies(...args),
    waitForOperator: (...args) => d.waitForOperator(...args),
    reportCloneFailure: (...args) => d.reportCloneFailure(...args),
    settleCloneTrial: (...args) => d.settleCloneTrial(...args),
  };
}

// The collaborators the dispatcher owns. They are built here, in one place, before the dispatcher's own state is set; each one holds only
// its port (or, for the modules not yet narrowed, the dispatcher itself).
export interface Collaborators {
  nudger: Nudger;
  waitKeeper: WaitKeeper;
  revertKeeper: RevertKeeper;
  branchRefresher: BranchRefresher;
  securityReview: SecurityReview;
  deliveryCheck: DeliveryCheck;
  ticketCleanup: TicketCleanup;
  idleReporter: IdleReporter;
  runWatcher: RunWatcher;
  scheduler: Scheduler;
  runLifecycle: RunLifecycle;
}

export function composeCollaborators(d: Dispatcher): Collaborators {
  const runWatcher = new RunWatcher(runWatcherPort(d));
  return {
    nudger: new Nudger(d),
    waitKeeper: new WaitKeeper(d),
    revertKeeper: new RevertKeeper(d),
    branchRefresher: new BranchRefresher(d),
    securityReview: new SecurityReview(d),
    deliveryCheck: new DeliveryCheck(deliveryCheckPort(d)),
    ticketCleanup: new TicketCleanup(d),
    idleReporter: new IdleReporter(d),
    runWatcher,
    scheduler: new Scheduler(schedulerPort(d)),
    runLifecycle: new RunLifecycle(runWatcher, (job, now) => pollReleasePlanAgent(d, job, now), {
      config: () => d.config,
      forge: () => d.forge,
      logger: () => d.logger,
      merger: () => d.merger,
      issueKey: (event) => d.issueKey(event),
      roundKindOf: (job) => d.roundKindOf(job),
      rounds: (event) => d.rounds(event),
      roundLimit: (event) => d.roundLimit(event),
      roundsUsedUp: (event) => d.roundsUsedUp(event),
    }),
  };
}
