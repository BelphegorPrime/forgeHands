import type { Context } from '@opentelemetry/api';
import type { Tracing } from '../trace.ts';
import type { Job } from '../types.ts';

/** What the origins need from the dispatcher, read at call time (see ./push-review.ts). */
export interface JobOriginsHost {
  readonly tracing: Tracing;
  readonly now: () => number;
}

/**
 * The webhook trace context and the enqueue time of each job. They are kept in memory only and taken once, by the first start that admits the
 * job, so a retry or a recovered job starts a root of its own.
 */
export class JobOrigins {
  private readonly host: JobOriginsHost;
  private readonly origins = new WeakMap<Job, { context: Context | undefined; enqueuedAt: number }>();

  constructor(host: JobOriginsHost) {
    this.host = host;
  }

  take(job: Job): { context: Context | undefined; enqueuedAt: number } | undefined {
    const origin = this.origins.get(job);
    this.origins.delete(job);
    return origin;
  }

  // A job added inside a webhook delivery remembers that delivery's trace and the moment it was enqueued. Nothing goes into the ledger.
  remember(job: Job): void {
    const context = this.host.tracing.current();
    if (context) this.origins.set(job, { context, enqueuedAt: this.host.now() });
  }
}
