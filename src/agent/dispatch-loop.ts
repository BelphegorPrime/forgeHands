import type { Forge } from '../forge/index.ts';
import type { JobStore } from '../store/jobs.ts';
import type { DirectConfig, Logger } from '../types.ts';
import type { LedgerSync } from './ledger-sync.ts';
import type { ReviewSweep } from './review-sweep.ts';
import type { Scheduler } from './scheduler.ts';
import type { Workspace } from './workspace.ts';

/** What the loop's timers need from the dispatcher, read at call time (see ./push-review.ts). */
export interface DispatchLoopHost {
  readonly config: DirectConfig;
  readonly forge: Forge;
  readonly jobs: Pick<JobStore, 'persist'>;
  readonly logger: Logger;
  readonly now: () => number;
  readonly workspace: Workspace;
  readonly ledgerSync: LedgerSync;
  readonly sweep: ReviewSweep;
  readonly scheduler: Scheduler;
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
  pass(): Promise<void>;
  refreshOperatorInbox(): Promise<void>;
}

/**
 * Drives the dispatch pass: a timer for the passes, one for the operator inbox while the forge can list issues, and the tick that runs a pass
 * after earlier gated work has settled. Only the loop knows whether a pass is due, running or stopped.
 */
export class DispatchLoop {
  private readonly host: DispatchLoopHost;
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<void> | null = null;
  private inboxTimer?: NodeJS.Timeout;
  private inboxStarted?: number;

  constructor(host: DispatchLoopHost) {
    this.host = host;
  }

  /** The time the operator inbox started being read, while it is read on a timer. */
  inboxStartedAt(): number | undefined {
    return this.inboxStarted;
  }

  /** The pass that is running now, if any. */
  currentPass(): Promise<void> | null {
    return this.current;
  }

  /** True once the loop has started, or while a pass runs: a run-time change of the queue must wait for startup then. */
  running(): boolean {
    return this.timer !== undefined || this.current !== null;
  }

  async start(intervalMs: number): Promise<void> {
    if (this.host.scheduler.clearQuotaHolds(this.host.now())) await this.host.jobs.persist(this.host.now());
    this.timer = setInterval(
      () => this.tick().catch((error) => this.host.logger.error('dispatch failed:', error.message)),
      intervalMs,
    );
    this.timer.unref?.();
    this.host.workspace.start();
    this.host.ledgerSync.start();
    this.host.sweep.start();
    if (this.host.config.forgeAccess && this.host.forge.listIssues && !this.inboxTimer) {
      this.inboxStarted = this.host.now();
      void this.host.refreshOperatorInbox();
      this.inboxTimer = setInterval(() => void this.host.refreshOperatorInbox(), 60_000);
      this.inboxTimer.unref?.();
    }
    return this.tick();
  }

  stop(): void {
    clearInterval(this.timer);
    clearInterval(this.inboxTimer);
    this.inboxTimer = undefined;
    this.inboxStarted = undefined;
    this.host.workspace.stop();
    this.host.ledgerSync.stop();
    this.host.sweep.stop();
  }

  tick(): Promise<void> {
    return this.host.exclusive(async () => {
      this.current = this.host.pass();
      try {
        await this.current;
      } finally {
        this.current = null;
      }
    });
  }
}
