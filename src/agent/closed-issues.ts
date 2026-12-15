import type { Forge } from '../forge/index.ts';
import type { JobLedger, JobStore } from '../store/jobs.ts';
import type { DirectConfig, ForgeEvent, Json, Logger, NormalizedEvent } from '../types.ts';
import { ticketKey } from '../utils/keys.ts';
import type { OpenDependencies } from './admission.ts';
import type { TicketCleanup } from './ticket-cleanup.ts';
import type { WaitKeeper } from './wait-keeper.ts';

/** What the closed-issue step needs from the dispatcher, read at call time (see ./push-review.ts). */
export interface ClosedIssuesHost {
  readonly config: DirectConfig;
  readonly forge: Forge;
  readonly jobs: Pick<JobStore, 'list' | 'operatorTickets' | 'persist'>;
  readonly logger: Logger;
  readonly now: () => number;
  readonly ticketCleanup: TicketCleanup;
  readonly waitKeeper: WaitKeeper;
  noteTicket(ticket: string, patch: Parameters<JobLedger['noteTicket']>[1]): void;
  isEpic(repository: string, issue: Json): boolean;
  openDependencies(event: NormalizedEvent, number: number): Promise<OpenDependencies>;
  startEpicReview(event: ForgeEvent, epic: Json): Promise<boolean>;
  tick(): Promise<void>;
}

/**
 * An issue closed: the jobs that waited for it may start, and an epic whose last sub-issue this was is reviewed. A closed issue also
 * clears the operator ticket it carried, so the human is not asked about it again.
 */
export class ClosedIssues {
  private readonly host: ClosedIssuesHost;

  constructor(host: ClosedIssuesHost) {
    this.host = host;
  }

  // An issue closed: what depended on it may start now (a waiting job), and an epic whose last dependency this was is reviewed.
  async onClosed(event: ForgeEvent): Promise<string> {
    const ticket = ticketKey(event.repository.full_name, event.issue.number);
    if (this.host.jobs.operatorTickets.delete(ticket)) await this.host.jobs.persist(this.host.now());
    await this.host.ticketCleanup.markClosed(ticket);
    this.host.noteTicket(ticket, { closed_seen_at: this.host.now() });
    if (!this.host.config.forgeAccess) return 'no_forge_access';
    await this.host.waitKeeper.releaseFileWaitsNow();
    let blocked: Json;
    try {
      blocked = await this.host.forge.blocks(event.repository.full_name, event.issue.number);
    } catch (error) {
      this.host.logger.error('could not read what #' + event.issue.number + ' blocks:', error.message);
      return 'blocks_unknown';
    }
    const outcome: string[] = [];
    let changed = false;
    for (const target of Array.isArray(blocked) ? blocked : []) {
      if (target.state !== 'open') continue;
      if ((await this.host.openDependencies(event, target.number)).length) continue;
      const base = ticketKey(event.repository.full_name, target.number) + ':';
      const waiting = this.host.jobs.list(true).filter((job) => job.status === 'waiting' && job.key.startsWith(base));
      if (waiting.length) {
        for (const job of waiting) {
          job.status = 'queued';
          delete job.waiting_for;
        }
        outcome.push('started #' + target.number);
        changed = true;
      } else if (this.host.isEpic(event.repository.full_name, target)) {
        if (await this.host.startEpicReview(event, target)) {
          outcome.push('epic #' + target.number + ' review');
          changed = true;
        }
      }
    }
    if (changed) {
      await this.host.jobs.persist(this.host.now());
      this.host.tick().catch((error) => this.host.logger.error('dispatch failed:', error.message));
    }
    return outcome.join(', ') || 'nothing_ready';
  }
}
