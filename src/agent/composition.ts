import type { BranchRefresherHost } from './branch-refresh.ts';
import type { DeliveryCheckHost } from './delivery.ts';
import type { Dispatcher } from './dispatch.ts';
import type { IdleReporterHost } from './idle.ts';
import type { NudgerHost } from './nudge.ts';
import type { ReleaseFlowHost } from './release-flow.ts';
import type { RevertKeeperHost } from './revert-keeper.ts';
import type { AfterRunHost } from './run-lifecycle.ts';
import type { RunWatcherHost } from './run-watcher.ts';
import type { SchedulerHost } from './scheduler.ts';
import type { SecurityReviewHost } from './security-review.ts';
import type { ForgeEvent } from '../types.ts';
import type { BranchCleanupHost } from './branch-cleanup.ts';
import type { CheckRegistry } from '../runtime/extensions.ts';
import type { DocumentationDriftHost } from './documentation-drift.ts';
import type { TicketCleanupHost } from './ticket-cleanup.ts';
import type { WaitKeeperHost } from './wait-keeper.ts';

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

export function runWatcherPort(read: () => Dispatcher): RunWatcherHost {
  return {
    get providerBlocks() {
      return read().providerBlocks;
    },
    get config() {
      return read().config;
    },
    get jobs() {
      return read().jobs;
    },
    get forge() {
      return read().forge;
    },
    get logger() {
      return read().logger;
    },
    get now() {
      return read().now;
    },
    get cooldowns() {
      return read().scheduler.cooldowns;
    },
    get runHistory() {
      return read().runHistory;
    },
    get providerBreaker() {
      return read().providerBreaker;
    },
    get scheduler() {
      return read().scheduler;
    },
    get branchRefresher() {
      return read().branchRefresher;
    },
    get deliveryCheck() {
      return read().deliveryCheck;
    },
    get epicGaps() {
      return read().epicGaps;
    },
    get inheritDeps() {
      return read().inheritDeps;
    },
    get nudger() {
      return read().nudger;
    },
    get securityReview() {
      return read().securityReview;
    },
    get waitKeeper() {
      return read().waitKeeper;
    },
    api: (...args) => read().api(...args),
    sendMessage: (...args) => read().sendMessage(...args),
    enqueue: (...args) => read().enqueue(...args),
    enqueueSameHeadReview: (...args) => read().enqueueSameHeadReview(...args),
    checkRoundsAfterRun: (...args) => read().checkRoundsAfterRun(...args),
    reportCloneFailure: (...args) => read().reportCloneFailure(...args),
    settleCloneTrial: (...args) => read().settleCloneTrial(...args),
    markForHuman: (...args) => read().markForHuman(...args),
    tell: (...args) => read().tell(...args),
    noteTicket: (...args) => read().noteTicket(...args),
    issueKey: (...args) => read().issueKey(...args),
    route: (...args) => read().route(...args),
    tierOf: (...args) => read().tierOf(...args),
    escalationTarget: (...args) => read().escalationTarget(...args),
    isPlannerLabel: (...args) => read().isPlannerLabel(...args),
    plannerWorkerLabel: (...args) => read().plannerWorkerLabel(...args),
    plannerReturnedToWorker: (...args) => read().plannerReturnedToWorker(...args),
  };
}

// The ports of the three collaborators that used to hold the whole dispatcher. Each getter and delegate reads the dispatcher at call
// time, so a replaced member is seen the same way it was before.
export function schedulerPort(read: () => Dispatcher): SchedulerHost {
  return {
    get send() {
      return read().send;
    },
    get config() {
      return read().config;
    },
    get jobs() {
      return read().jobs;
    },
    get forge() {
      return read().forge;
    },
    get logger() {
      return read().logger;
    },
    get now() {
      return read().now;
    },
    get cloneBreaker() {
      return read().cloneBreaker;
    },
    get providerBreaker() {
      return read().providerBreaker;
    },
    get workspace() {
      return read().workspace;
    },
    get merger() {
      return read().merger;
    },
    get deliveryCheck() {
      return read().deliveryCheck;
    },
    get nudger() {
      return read().nudger;
    },
    get preflight() {
      return read().preflight;
    },
    get revertKeeper() {
      return read().revertKeeper;
    },
    get securityReview() {
      return read().securityReview;
    },
    get waitKeeper() {
      return read().waitKeeper;
    },
    get runHistory() {
      return read().runHistory;
    },
    get tracing() {
      return read().tracing;
    },
    takeJobOrigin: (...args) => read().takeJobOrigin(...args),
    get backend() {
      return read().backend;
    },
    abandonCloneTrial: (...args) => read().abandonCloneTrial(...args),
    admitCloneTrial: (...args) => read().admitCloneTrial(...args),
    confirmCloneTrial: (...args) => read().confirmCloneTrial(...args),
    reportDocumentationDrift: (...args) => read().reportDocumentationDrift(...args),
    commitGreen: (...args) => read().commitGreen(...args),
    commitRecovered: (...args) => read().commitRecovered(...args),
    effectiveRoute: (...args) => read().effectiveRoute(...args),
    escalationTarget: (...args) => read().escalationTarget(...args),
    forgeLoginForToken: (...args) => read().forgeLoginForToken(...args),
    holdsCiOutcome: (...args) => read().holdsCiOutcome(...args),
    isPlannerLabel: (...args) => read().isPlannerLabel(...args),
    isStale: (...args) => read().isStale(...args),
    endPullOfClosedTicket: (...args) => read().endPullOfClosedTicket(...args),
    limitFor: (...args) => read().limitFor(...args),
    openDependencies: (...args) => read().openDependencies(...args),
    roundsUsedUp: (...args) => read().roundsUsedUp(...args),
    route: (...args) => read().route(...args),
    sameHeadReviewEligible: (...args) => read().sameHeadReviewEligible(...args),
    secretValues: (...args) => read().secretValues(...args),
    tierOf: (...args) => read().tierOf(...args),
    usedFor: (...args) => read().usedFor(...args),
  };
}

// The ports of the three collaborators that used to hold the whole dispatcher. Each getter and delegate reads the dispatcher at call
// time, so a replaced member is seen the same way it was before.
export function deliveryCheckPort(read: () => Dispatcher): DeliveryCheckHost {
  return {
    get config() {
      return read().config;
    },
    get forge() {
      return read().forge;
    },
    get jobs() {
      return read().jobs;
    },
    get logger() {
      return read().logger;
    },
    get now() {
      return read().now;
    },
    get handback() {
      return read().handback;
    },
    get merger() {
      return read().merger;
    },
    get runWatcher() {
      return read().runWatcher;
    },
    forgeLoginForToken: (...args) => read().forgeLoginForToken(...args),
    isPlannerLabel: (...args) => read().isPlannerLabel(...args),
    markForHuman: (...args) => read().markForHuman(...args),
    operatorDependencies: (...args) => read().operatorDependencies(...args),
    waitForOperator: (...args) => read().waitForOperator(...args),
    reportCloneFailure: (...args) => read().reportCloneFailure(...args),
    settleCloneTrial: (...args) => read().settleCloneTrial(...args),
  };
}

// The ports of the four collaborators that take a small host: each member reads the dispatcher at call time, as above.
export function nudgerPort(read: () => Dispatcher): NudgerHost {
  return {
    get config() {
      return read().config;
    },
    get jobs() {
      return read().jobs;
    },
    get logger() {
      return read().logger;
    },
    get now() {
      return read().now;
    },
    get backend() {
      return read().backend;
    },
    branchExists: (...args) => read().branchExists(...args),
    sendMessage: (...args) => read().sendMessage(...args),
  };
}

export function waitKeeperPort(read: () => Dispatcher): WaitKeeperHost {
  return {
    get config() {
      return read().config;
    },
    get forge() {
      return read().forge;
    },
    get jobs() {
      return read().jobs;
    },
    get logger() {
      return read().logger;
    },
    get now() {
      return read().now;
    },
    tick: () => read().tick(),
  };
}

export function securityReviewPort(read: () => Dispatcher): SecurityReviewHost {
  return {
    get config() {
      return read().config;
    },
    get forge() {
      return read().forge;
    },
    get jobs() {
      return read().jobs;
    },
    get logger() {
      return read().logger;
    },
    get now() {
      return read().now;
    },
    get merger() {
      return read().merger;
    },
    issueKey: (event) => read().issueKey(event),
  };
}

export function branchCleanupPort(read: () => Dispatcher): BranchCleanupHost {
  return {
    get config() {
      return read().config;
    },
    get forge() {
      return read().forge;
    },
    get jobs() {
      return read().jobs;
    },
    get logger() {
      return read().logger;
    },
    get now() {
      return read().now;
    },
  };
}

export function ticketCleanupPort(read: () => Dispatcher): TicketCleanupHost {
  return {
    get config() {
      return read().config;
    },
    get forge() {
      return read().forge;
    },
    get jobs() {
      return read().jobs;
    },
    get logger() {
      return read().logger;
    },
    get now() {
      return read().now;
    },
    get workspace() {
      return read().workspace;
    },
    get backend() {
      return read().backend;
    },
  };
}

// The port of the revert keeper: each member reads the dispatcher at call time, as above.
export function revertKeeperPort(read: () => Dispatcher): RevertKeeperHost {
  return {
    get config() {
      return read().config;
    },
    get jobs() {
      return read().jobs;
    },
    get forge() {
      return read().forge;
    },
    get logger() {
      return read().logger;
    },
    get now() {
      return read().now;
    },
    get notifier() {
      return read().notifier;
    },
    commitRecovered: (...args) => read().commitRecovered(...args),
    enqueueOne: (...args) => read().enqueueOne(...args),
    lastRunLabel: (...args) => read().lastRunLabel(...args),
    secretValues: (...args) => read().secretValues(...args),
    tell: (...args) => read().tell(...args),
    tick: () => read().tick(),
  };
}

// The port of the branch refresher: each member reads the dispatcher at call time, as above.
export function branchRefresherPort(read: () => Dispatcher): BranchRefresherHost {
  return {
    get config() {
      return read().config;
    },
    get forge() {
      return read().forge;
    },
    get jobs() {
      return read().jobs;
    },
    get logger() {
      return read().logger;
    },
    get now() {
      return read().now;
    },
    get merger() {
      return read().merger;
    },
    issueKey: (event) => read().issueKey(event),
    conflictRoundsOf: (event) => read().conflictRoundsOf(event),
    tick: () => read().tick(),
    roundsUsedUp: (...args) => read().roundsUsedUp(...args),
    markForHuman: (...args) => read().markForHuman(...args),
  };
}

// The port of the idle reporter: each member reads the dispatcher at call time, so a replaced scheduler or waitKeeper is seen as before.
export function idleReporterPort(read: () => Dispatcher): IdleReporterHost {
  return {
    get config() {
      return read().config;
    },
    get jobs() {
      return read().jobs;
    },
    get lastStart() {
      return read().lastStart;
    },
    get logger() {
      return read().logger;
    },
    get notifier() {
      return read().notifier;
    },
    get reminder() {
      return read().reminder;
    },
    get scheduler() {
      return read().scheduler;
    },
    get waitKeeper() {
      return read().waitKeeper;
    },
    operatorWaiting: () => read().operatorWaiting(),
  };
}

// The host of the run observer. Each member reads the dispatcher at call time.
export function runLifecycleHost(read: () => Dispatcher): AfterRunHost {
  return {
    config: () => read().config,
    forge: () => read().forge,
    logger: () => read().logger,
    merger: () => read().merger,
    issueKey: (event) => read().issueKey(event),
    roundKindOf: (job) => read().roundKindOf(job),
    rounds: (event) => read().rounds(event),
    roundLimit: (event) => read().roundLimit(event),
    roundsUsedUp: (event) => read().roundsUsedUp(event),
  };
}

/** The documentation drift report's port over the dispatcher as it is at call time. */
export function documentationDriftPort(read: () => Dispatcher, checks: CheckRegistry): DocumentationDriftHost {
  return {
    get config() {
      return read().config;
    },
    get forge() {
      return read().forge;
    },
    get jobs() {
      return read().jobs;
    },
    get logger() {
      return read().logger;
    },
    get now() {
      return read().now;
    },
    get merger() {
      return read().merger;
    },
    checks,
  };
}
