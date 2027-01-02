// The tokens of the values the application is built from. Declared apart from the composition root so that a class can name the token
// it is injected with without importing the container. The types are checked where a token is registered and resolved.

import type { AgentsMdCheck } from '../agent/agents-md-check.ts';
import type { AuditAnchor } from '../agent/audit-anchor.ts';
import type { BranchRefresher } from '../agent/branch-refresh.ts';
import type { DeliveryCheck, DeliveryCheckHost } from '../agent/delivery.ts';
import type { IdleReporter } from '../agent/idle.ts';
import type { Nudger } from '../agent/nudge.ts';
import type { RepositoryGrantBrokers } from '../agent/repository-grant.ts';
import type { RevertKeeper } from '../agent/revert-keeper.ts';
import type { AfterRunHost, RunLifecycle } from '../agent/run-lifecycle.ts';
import type { RunWatcher, RunWatcherHost } from '../agent/run-watcher.ts';
import type { PinnedCheck } from '../types/factory.ts';
import type { Scheduler, SchedulerHost } from '../agent/scheduler.ts';
import type { SecurityReview } from '../agent/security-review.ts';
import type { BranchCleanup } from '../agent/branch-cleanup.ts';
import type { TicketCleanup } from '../agent/ticket-cleanup.ts';
import type { WaitKeeper } from '../agent/wait-keeper.ts';
import type { Notifier } from '../notify/index.ts';
import type { JobLedger } from '../store/job-store.ts';
import type { Tracing } from '../trace.ts';
import type { DirectConfig, Fetch, ForgeEvent, Job, Logger } from '../types.ts';
import { token } from './container.ts';
import type { CheckRegistry } from './extensions.ts';
import type { StateFiles } from './files.ts';

export const directConfig = token<DirectConfig>('forgehands.direct-config');
export const jobLedger = token<JobLedger>('forgehands.job-ledger');
export const fetchService = token<Fetch>('forgehands.fetch');
export const loggerService = token<Logger>('forgehands.logger');
// The atomic replace and read helper of the state files. The run history and the stores write through it, so a test can replace the file system.
export const stateFilesService = token<StateFiles>('forgehands.state-files');
export const clockService = token<() => number>('forgehands.clock');
// Optional: a class that injects one of these gets undefined when nothing is registered for it (see the isOptional option).
export const notifierService = token<Notifier>('forgehands.notifier');
export const tracingService = token<Tracing>('forgehands.tracing');
// The brokers of the trusted forge instances. The composition root registers an empty map until a forge adapter supports grants.
export const repositoryGrantBrokers = token<RepositoryGrantBrokers>('forgehands.repository-grant-brokers');

// The built-in workflow checks. The config file selects from the same registry the checks run in.
export const checkRegistryService = token<CheckRegistry>('forgehands.check-registry');

// The ports the four collaborators of the dispatcher's run and scheduling work take. The composition root (dispatcher.ts) provides them.
export const schedulerHost = token<SchedulerHost>('forgehands.scheduler-host');
export const runWatcherHost = token<RunWatcherHost>('forgehands.run-watcher-host');
export const deliveryCheckHost = token<DeliveryCheckHost>('forgehands.delivery-check-host');
export const runLifecycleHost = token<AfterRunHost>('forgehands.run-lifecycle-host');
export const runLifecyclePoll = token<(job: Job, now: number) => Promise<boolean>>('forgehands.run-lifecycle-poll');

// The four collaborators, built by the composition root (dispatcher.ts) and injected into the dispatcher.
export const schedulerService = token<Scheduler>('forgehands.scheduler');
export const runWatcherService = token<RunWatcher>('forgehands.run-watcher');
export const deliveryCheckService = token<DeliveryCheck>('forgehands.delivery-check');
export const runLifecycleService = token<RunLifecycle>('forgehands.run-lifecycle');

// The four collaborators with small hosts, built by the composition root from their ports and injected into the dispatcher.
export const nudgerService = token<Nudger>('forgehands.nudger');
export const waitKeeperService = token<WaitKeeper>('forgehands.wait-keeper');
export const securityReviewService = token<SecurityReview>('forgehands.security-review');
export const ticketCleanupService = token<TicketCleanup>('forgehands.ticket-cleanup');
export const branchCleanupService = token<BranchCleanup>('forgehands.branch-cleanup');

// The revert keeper, built by the composition root from its port and injected into the dispatcher.
export const revertKeeperService = token<RevertKeeper>('forgehands.revert-keeper');
export const branchRefresherService = token<BranchRefresher>('forgehands.branch-refresher');
export const idleReporterService = token<IdleReporter>('forgehands.idle-reporter');
export const documentationDriftService = token<(event: ForgeEvent, pins?: PinnedCheck[]) => Promise<void>>(
  'forgehands.documentation-drift',
);
// Started by the entry point next to the dispatcher, whose forge and ledger it uses.
export const agentsMdCheckService = token<AgentsMdCheck>('forgehands.agents-md-check');
export const auditAnchorService = token<AuditAnchor>('forgehands.audit-anchor');
