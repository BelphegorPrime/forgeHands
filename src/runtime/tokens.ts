// The tokens of the values the application is built from. Declared apart from the composition root so that a class can name the token
// it is injected with without importing the container. The types are checked where a token is registered and resolved.
import type { DirectConfig, Fetch, Job, Logger } from '../types.ts';
import type { SchedulerHost } from '../agent/scheduler.ts';
import type { RunWatcherHost } from '../agent/run-watcher.ts';
import type { DeliveryCheckHost } from '../agent/delivery.ts';
import type { AfterRunHost, RunLifecycle } from '../agent/run-lifecycle.ts';
import type { RunWatcher } from '../agent/run-watcher.ts';
import type { Scheduler } from '../agent/scheduler.ts';
import type { DeliveryCheck } from '../agent/delivery.ts';
import type { JobLedger } from '../store/job-store.ts';
import type { Notifier } from '../notify/index.ts';
import type { Tracing } from '../trace.ts';
import { token } from './container.ts';

export const directConfig = token<DirectConfig>('forgehands.direct-config');
export const jobLedger = token<JobLedger>('forgehands.job-ledger');
export const fetchService = token<Fetch>('forgehands.fetch');
export const loggerService = token<Logger>('forgehands.logger');
export const clockService = token<() => number>('forgehands.clock');
// Optional: a class that injects one of these gets undefined when nothing is registered for it (see the isOptional option).
export const notifierService = token<Notifier>('forgehands.notifier');
export const tracingService = token<Tracing>('forgehands.tracing');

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
