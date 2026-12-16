// The tokens of the values the application is built from. Declared apart from the composition root so that a class can name the token
// it is injected with without importing the container. The types are checked where a token is registered and resolved.
import type { DirectConfig, Fetch, Logger } from '../types.ts';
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
