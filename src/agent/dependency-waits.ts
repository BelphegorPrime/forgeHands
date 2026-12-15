import type { Forge } from '../forge/index.ts';
import type { JobStore } from '../store/jobs.ts';
import type { DirectConfig, Job, Logger, NormalizedEvent } from '../types.ts';
import type { Issue } from '../types/forge.ts';
import type { OpenDependencies } from './admission.ts';
import type { OperatorEntry } from './operator.ts';
import type { OperatorTickets } from './operator-tickets.ts';
import type { TicketCleanup } from './ticket-cleanup.ts';

/** The dependency numbers that belong to this repository, for the ledger's local blockers. */
function localDependencyNumbers(repository: string, dependencies: Issue[]): number[] {
  const own = repository.toLowerCase();
  return dependencies.filter((issue) => issue.dependencyRepository === own).map((issue) => issue.number);
}

/** What the dependency waits need from the dispatcher, read at call time (see ./push-review.ts). */
export interface DependencyWaitsHost {
  readonly config: DirectConfig;
  readonly forge: Forge;
  readonly jobs: Pick<JobStore, 'isDeletedInForge' | 'operatorTickets' | 'persist'>;
  readonly logger: Logger;
  readonly now: () => number;
  readonly ticketCleanup: Pick<TicketCleanup, 'checkAndDropDeleted'>;
  readonly operatorTickets: Pick<OperatorTickets, 'noteOperator' | 'tellOperator'>;
}

/**
 * Which open issues a ticket waits for: the open dependencies it is held back by, the operator tickets among them, and the waiting state a
 * job takes while it does. A failed read holds nothing back (see the methods).
 */
export class DependencyWaits {
  private readonly host: DependencyWaitsHost;

  constructor(host: DependencyWaitsHost) {
    this.host = host;
  }

  // The operator tickets for /status (waiting_for_human): the ones not closed yet, with their titles.
  operatorWaiting(): OperatorEntry[] {
    return [...this.host.jobs.operatorTickets.values()].map((record) => ({
      repository: record.repository,
      issue: record.issue,
      pr: null,
      since: record.at,
      reason: 'operator_prerequisite',
      title: record.title,
    }));
  }

  // The open operator tickets an issue depends on. A failed read counts as none (the run is judged as it always was).
  async operatorDependencies(repository: string, number: number): Promise<Issue[]> {
    try {
      const dependencies = await this.host.forge.dependencies(repository, number);
      return (Array.isArray(dependencies) ? dependencies : []).filter(
        (issue) =>
          issue.state === 'open' && (issue.labels || []).some((label) => label.name === this.host.config.operatorLabel),
      );
    } catch (error) {
      this.host.logger.error('could not read the dependencies of #' + number + ':', error.message);
      return [];
    }
  }

  // A worker made an operator ticket for what it needs and its ticket depends on it: the ticket waits for it (no hand-back, no retry). The run is
  // not a failed delivery; when the operator ticket is closed, onClosed starts the waiting job again like any other dependent.
  async waitForOperator(job: Job, prerequisites: Issue[]): Promise<void> {
    const repository = job.event.repository.full_name;
    for (const issue of prerequisites) {
      if (this.host.operatorTickets.noteOperator(repository, issue.number, issue.title ?? ''))
        this.host.operatorTickets.tellOperator(repository, issue.number, issue.title ?? '', issue.html_url ?? null);
    }
    Object.assign(job, {
      status: 'waiting',
      waiting_for: prerequisites.map((issue) => issue.number),
      waiting_for_local: localDependencyNumbers(repository, prerequisites),
      started: undefined,
      conversation_id: undefined,
      finished: undefined,
      result: undefined,
    });
    await this.host.jobs.persist(this.host.now());
  }

  // The open issues the given issue depends on. Without Forgejo access, or when the call fails, none: the issue is not held back.
  // A 404 here is not a read error: the ticket's own read tells a deleted ticket (its waiting jobs are dropped, and a job of it is `deleted` when the
  // caller looks again) from a ticket without dependencies (nothing to wait for). Only a 404 of the ticket itself counts as deleted.
  async openDependencies(event: NormalizedEvent, number: number): Promise<OpenDependencies> {
    if (!this.host.config.forgeAccess) return [];
    try {
      const dependencies = await this.host.forge.dependencies(event.repository.full_name, number);
      // An issue marked deleted in the forge (see LedgerSync) cannot be waited for, whatever the dependency list still says.
      const open = (Array.isArray(dependencies) ? dependencies : []).filter(
        (issue) =>
          issue.state === 'open' && !this.host.jobs.isDeletedInForge(event.repository.full_name + '#' + issue.number),
      );
      const numbers: OpenDependencies = open.map((issue) => issue.number);
      numbers.local = localDependencyNumbers(event.repository.full_name, open);
      return numbers;
    } catch (error) {
      if (/HTTP 404\b/.test(error.message) && !('pull_request' in event && event.pull_request)) {
        await this.host.ticketCleanup.checkAndDropDeleted(event.repository.full_name, number);
        return [];
      }
      this.host.logger.error('could not read the dependencies of #' + number + ':', error.message);
      return [];
    }
  }
}
