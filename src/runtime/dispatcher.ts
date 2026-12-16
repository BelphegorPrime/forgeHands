import { Dispatcher } from '../agent/dispatch.ts';
import type { Notifier } from '../notify/index.ts';
import type { JobLedger } from '../store/job-store.ts';
import type { Tracing } from '../trace.ts';
import type { DirectConfig, Fetch, Logger } from '../types.ts';
import { Scope } from './container.ts';
import { Scheduler } from '../agent/scheduler.ts';
import { RunWatcher } from '../agent/run-watcher.ts';
import { DeliveryCheck } from '../agent/delivery.ts';
import { RunLifecycle } from '../agent/run-lifecycle.ts';
import { deliveryCheckPort, runLifecycleHost, runWatcherPort, schedulerPort } from '../agent/composition.ts';
import { pollReleasePlanAgent } from '../release/plan-agent.ts';
import {
  clockService,
  deliveryCheckHost,
  deliveryCheckService,
  directConfig,
  fetchService,
  jobLedger,
  loggerService,
  notifierService,
  runLifecycleHost as runLifecycleHostToken,
  runLifecyclePoll,
  runLifecycleService,
  runWatcherHost,
  runWatcherService,
  schedulerHost,
  schedulerService,
  tracingService,
} from './tokens.ts';

// Registers the dispatcher and the four collaborators it used to build with `new`. Their ports read the dispatcher lazily, so the
// dispatcher can be built after them: the ports are only read once it exists.
export function registerDispatcher(scope: Scope): Dispatcher {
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
  scope.provide(schedulerService, (s) => new Scheduler(s.resolve(schedulerHost)));
  scope.provide(runWatcherService, (s) => new RunWatcher(s.resolve(runWatcherHost)));
  scope.provide(deliveryCheckService, (s) => new DeliveryCheck(s.resolve(deliveryCheckHost)));
  scope.provide(
    runLifecycleService,
    (s) =>
      new RunLifecycle(s.resolve(runWatcherService), s.resolve(runLifecyclePoll), s.resolve(runLifecycleHostToken)),
  );
  scope.singleton(Dispatcher);
  built = scope.resolve(Dispatcher);
  return built;
}

/** A dispatcher on its own scope, for tests and tools: the same arguments as the constructor, and the same services. */
export function createDispatcher(
  config: DirectConfig,
  jobs: JobLedger,
  send: Fetch = fetch,
  logger: Logger = console,
  now: () => number = Date.now,
  notifier?: Notifier,
  tracing?: Tracing,
): Dispatcher {
  const scope = new Scope();
  scope.value(directConfig, config);
  scope.value(jobLedger, jobs);
  scope.value(fetchService, send);
  scope.value(loggerService, logger);
  scope.value(clockService, now);
  if (notifier) scope.value(notifierService, notifier);
  if (tracing) scope.value(tracingService, tracing);
  return registerDispatcher(scope);
}
