import { AgentsMdCheck } from '../agent/agents-md-check.ts';
import { AuditAnchor } from '../agent/audit-anchor.ts';
import { createForgeWithAccess } from '../forge/index.ts';
import { BranchRefresher } from '../agent/branch-refresh.ts';
import {
  branchRefresherPort,
  deliveryCheckPort,
  documentationDriftPort,
  idleReporterPort,
  nudgerPort,
  revertKeeperPort,
  runLifecycleHost,
  runWatcherPort,
  schedulerPort,
  securityReviewPort,
  branchCleanupPort,
  ticketCleanupPort,
  waitKeeperPort,
} from '../agent/composition.ts';
import { DeliveryCheck } from '../agent/delivery.ts';
import { Dispatcher } from '../agent/dispatch.ts';
import { DocumentationDrift } from '../agent/documentation-drift.ts';
import { IdleReporter } from '../agent/idle.ts';
import { Nudger } from '../agent/nudge.ts';
import { RevertKeeper } from '../agent/revert-keeper.ts';
import { RunLifecycle } from '../agent/run-lifecycle.ts';
import { RunWatcher } from '../agent/run-watcher.ts';
import { Scheduler } from '../agent/scheduler.ts';
import { SecurityReview } from '../agent/security-review.ts';
import { BranchCleanup } from '../agent/branch-cleanup.ts';
import { TicketCleanup } from '../agent/ticket-cleanup.ts';
import { WaitKeeper } from '../agent/wait-keeper.ts';
import type { Notifier } from '../notify/index.ts';
import type { RepositoryGrantBrokers } from '../agent/repository-grant.ts';
import { pollReleasePlanAgent } from '../release/plan-agent.ts';
import type { JobLedger } from '../store/job-store.ts';
import type { Tracing } from '../trace.ts';
import type { DirectConfig, Fetch, Logger } from '../types.ts';
import { Scope } from './container.ts';
import { type CheckRegistry, createCheckRegistry } from './extensions.ts';
import { createStateFiles } from './files.ts';
import {
  agentsMdCheckService,
  auditAnchorService,
  branchRefresherService,
  checkRegistryService,
  clockService,
  deliveryCheckHost,
  deliveryCheckService,
  directConfig,
  documentationDriftService,
  fetchService,
  idleReporterService,
  jobLedger,
  loggerService,
  notifierService,
  nudgerService,
  revertKeeperService,
  runLifecycleHost as runLifecycleHostToken,
  runLifecyclePoll,
  runLifecycleService,
  runWatcherHost,
  runWatcherService,
  schedulerHost,
  repositoryGrantBrokers,
  schedulerService,
  securityReviewService,
  stateFilesService,
  ticketCleanupService,
  branchCleanupService,
  tracingService,
  waitKeeperService,
} from './tokens.ts';

// Registers the dispatcher and the eleven collaborators it used to build with `new`. Their ports read the dispatcher lazily, so the
// dispatcher can be built after them: the ports are only read once it exists.
// The grant brokers default to none: until a forge adapter supports grants, a broker-required role is held as unsupported.
export function registerDispatcher(scope: Scope, grantBrokers: RepositoryGrantBrokers = new Map()): Dispatcher {
  scope.value(repositoryGrantBrokers, grantBrokers);
  let built: Dispatcher | undefined;
  const read = (): Dispatcher => {
    if (!built) throw new Error('the dispatcher is not built yet');
    return built;
  };
  scope.provide(schedulerHost, () => schedulerPort(read));
  scope.provide(runWatcherHost, () => runWatcherPort(read));
  scope.provide(deliveryCheckHost, () => deliveryCheckPort(read));
  scope.provide(runLifecycleHostToken, () => runLifecycleHost(read));
  scope.provide(runLifecyclePoll, () => (job, now) => pollReleasePlanAgent(read(), job, now));
  // The four are built here, not by the container's autowiring: the release tools import these modules and run without a build.
  scope.provide(schedulerService, (s) => new Scheduler(s.resolve(schedulerHost), s.resolve(repositoryGrantBrokers)));
  scope.provide(runWatcherService, (s) => new RunWatcher(s.resolve(runWatcherHost)));
  scope.provide(deliveryCheckService, (s) => new DeliveryCheck(s.resolve(deliveryCheckHost)));
  scope.provide(
    runLifecycleService,
    (s) =>
      new RunLifecycle(s.resolve(runWatcherService), s.resolve(runLifecyclePoll), s.resolve(runLifecycleHostToken)),
  );
  // The four with small hosts: the same lazy ports, so they read the dispatcher as it is when they are used.
  scope.provide(nudgerService, () => new Nudger(nudgerPort(read)));
  scope.provide(waitKeeperService, () => new WaitKeeper(waitKeeperPort(read)));
  scope.provide(securityReviewService, () => new SecurityReview(securityReviewPort(read)));
  scope.provide(ticketCleanupService, () => new TicketCleanup(ticketCleanupPort(read)));
  scope.provide(branchCleanupService, () => new BranchCleanup(branchCleanupPort(read)));
  scope.provide(revertKeeperService, () => new RevertKeeper(revertKeeperPort(read)));
  scope.provide(branchRefresherService, () => new BranchRefresher(branchRefresherPort(read)));
  scope.provide(idleReporterService, () => new IdleReporter(idleReporterPort(read)));
  scope.provide(documentationDriftService, (s) => {
    const drift = new DocumentationDrift(documentationDriftPort(read, s.resolve(checkRegistryService)));
    return (event, pins) => drift.report(event, pins);
  });
  scope.provide(agentsMdCheckService, () => new AgentsMdCheck(read()));
  scope.provide(auditAnchorService, () => {
    const { config, send } = read();
    const access = config.auditAnchor && config.forgeAccess;
    return new AuditAnchor(
      read(),
      access ? createForgeWithAccess(config, { url: access.url, token: config.auditAnchor!.token }, send) : null,
    );
  });
  scope.singleton(Dispatcher);
  built = scope.resolve(Dispatcher);
  return built;
}

/** A dispatcher on its own scope, for tests and tools: the same arguments as the constructor, and the same services. */
export function createDispatcher(
  config: DirectConfig,
  jobs: JobLedger,
  send: Fetch,
  logger: Logger = console,
  now: () => number = Date.now,
  notifier?: Notifier,
  tracing?: Tracing,
  grantBrokers: RepositoryGrantBrokers = new Map(),
  checks: CheckRegistry = createCheckRegistry(),
): Dispatcher {
  const scope = new Scope();
  scope.value(directConfig, config);
  scope.value(jobLedger, jobs);
  scope.value(fetchService, send);
  scope.value(loggerService, logger);
  scope.value(clockService, now);
  scope.value(checkRegistryService, checks);
  // The standalone scope has no file service, so it takes the same helper the application's file service is made from.
  scope.value(stateFilesService, createStateFiles());
  if (notifier) scope.value(notifierService, notifier);
  if (tracing) scope.value(tracingService, tracing);
  return registerDispatcher(scope, grantBrokers);
}
