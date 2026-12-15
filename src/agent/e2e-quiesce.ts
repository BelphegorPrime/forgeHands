import { setTimeout as sleep } from 'node:timers/promises';
import { isDry } from '../dry.ts';
import type { Job } from '../types.ts';
import { TERMINAL } from './run-states.ts';
import type { JobStore } from '../store/jobs.ts';
import type { DirectConfig, Fetch } from '../types.ts';
import { ticketKey } from '../utils/keys.ts';
import type { RunWatcher } from './run-watcher.ts';
import type { TicketCleanup } from './ticket-cleanup.ts';

/** What the end-to-end quiesce needs from the dispatcher, read at call time (see ./push-review.ts). */
export interface E2eQuiesceHost {
  readonly config: DirectConfig;
  readonly jobs: Pick<JobStore, 'list' | 'persist'>;
  readonly ticketCleanup: TicketCleanup;
  readonly runWatcher: RunWatcher;
  readonly e2eTickets: Set<string>;
  readonly cloneBreakerHydrated: boolean;
  readonly now: () => number;
  loopRunning(): boolean;
  api(method: string, path: string, body?: unknown, repository?: string, timeoutMs?: number): Promise<Response>;
}

/**
 * The end-to-end suite's own tickets: a startup recovery pauses the suite's repository and waits for its jobs to stop, and a ticket the suite
 * created is left to the suite. Both are refused once dispatch has started, because the recovery would race it.
 */
export class E2eQuiesce {
  private readonly host: E2eQuiesceHost;
  private e2eQuiescing = false;

  constructor(host: E2eQuiesceHost) {
    this.host = host;
  }

  // Only interrupted-fixture startup recovery calls this, before intake and before touching its branches.
  async quiesceE2eJobs(repository: string, tickets: readonly number[], pulls: readonly number[]): Promise<void> {
    if (this.host.loopRunning() || this.host.cloneBreakerHydrated || this.e2eQuiescing)
      throw new Error('E2E quiescence requires startup before dispatch');
    const selected = this.host.ticketCleanup.e2eJobs(repository, tickets, pulls);
    if (!selected.length) return;
    if (isDry(this.host.config, repository))
      throw new Error('E2E quiescence cannot verify active jobs in dry-run mode');

    const matched = new Set(selected);
    const otherConversations = new Set(
      this.host.jobs
        .list(true)
        .filter((job) => !matched.has(job))
        .map((job) => job.conversation_id),
    );
    const groups = new Map<string, Job[]>();
    for (const job of selected) {
      const id = job.conversation_id;
      if (!id) {
        if (job.status === 'running') throw new Error('Cannot verify a running E2E job without a conversation ID');
        continue;
      }
      if (!id.trim() || id === '.' || id === '..') throw new Error('Cannot verify an invalid E2E conversation ID');
      if (otherConversations.has(id))
        throw new Error('Cannot quiesce an E2E conversation shared with an unrelated active job');
      const group = groups.get(id) ?? [];
      group.push(job);
      groups.set(id, group);
    }

    const persistOrRestore = async (rows: readonly Job[], change: () => Promise<void>): Promise<void> => {
      const before = rows.map((row) => ({ row, saved: { ...row } }));
      try {
        await change();
      } catch (error) {
        // Failed persistence must not make these rows disappear from the next startup recovery attempt.
        for (const { row, saved } of before) {
          for (const key of Object.keys(row) as (keyof Job)[])
            if (!Object.hasOwn(saved, key)) delete (row as Partial<Job>)[key];
          Object.assign(row, saved);
        }
        throw error;
      }
    };
    const clearDispatchMetadata = (job: Job): void => {
      delete job.waiting_for;
      delete job.waiting_for_files;
      delete job.waiting_for_run;
      delete job.next_try;
      delete job.retry_at;
    };
    const timeout = Math.min(this.host.config.timeoutMs, 5000);
    const active = new Set(['running', 'starting', 'queued', 'pending']);
    this.e2eQuiescing = true;
    try {
      const unstarted = selected.filter((job) => !job.conversation_id);
      await persistOrRestore(unstarted, async () => {
        unstarted.forEach(clearDispatchMetadata);
        await this.host.ticketCleanup.dropUnstartedE2eJobs(unstarted);
      });
      for (const [id, rows] of groups) {
        const path = '/api/conversations/' + encodeURIComponent(id);
        const inactive = async (): Promise<string | undefined> => {
          const response = await this.host.api('GET', path, undefined, repository, timeout);
          if (response.status === 404) return 'deleted';
          if (!response.ok) throw new Error('Could not read E2E conversation state (HTTP ' + response.status + ')');
          const data = (await response.json()) as { execution_status?: unknown; status?: unknown } | null;
          const state = data?.execution_status || data?.status;
          if (typeof state === 'string' && (state === 'idle' || TERMINAL.has(state))) return state;
          if (typeof state === 'string' && active.has(state)) return undefined;
          throw new Error('Cannot verify unknown E2E conversation state');
        };
        let stopped = await inactive();
        if (!stopped) {
          const pause = await this.host.api('POST', path + '/pause', undefined, repository, timeout);
          if (!pause.ok && pause.status !== 404)
            throw new Error('Could not pause E2E conversation (HTTP ' + pause.status + ')');
          // Both a successful pause request and a pause 404 need independent proof from GET.
          for (let poll = 0; poll < 8 && !stopped; poll += 1) {
            if (poll) await sleep(250);
            stopped = await inactive();
          }
        }
        if (!stopped) throw new Error('Timed out waiting for E2E conversation inactivity');
        const now = this.host.now();
        // One provider conversation may have several E2E rows. Keep one terminal digest after inactivity is proved.
        await this.host.runWatcher.captureHistory(
          rows[0]!,
          stopped === 'idle' || stopped === 'paused' ? 'interrupted' : stopped,
          now,
        );
        await persistOrRestore(rows, async () => {
          for (const row of rows) {
            Object.assign(row, {
              status: 'deleted',
              finished: now,
              result: 'dropped: interrupted E2E conversation verified inactive',
            });
            clearDispatchMetadata(row);
          }
          await this.host.jobs.persist(now);
        });
      }
    } finally {
      this.e2eQuiescing = false;
    }
  }

  // A ticket the end-to-end suite created is left to the suite: the ticket watchdog does not restart or block it (src/e2e, ReviewSweep.watchStalled).
  // It is kept for the life of the process; a closed ticket is no candidate of the watchdog anyway.
  exemptE2eTicket(repository: string, number: number): void {
    this.host.e2eTickets.add(ticketKey(repository, number));
  }
}
