import { isDry } from '../dry.ts';
import type { Forge } from '../forge/index.ts';
import type { JobStore } from '../store/jobs.ts';
import type { DirectConfig, ForgeEvent, Logger } from '../types.ts';
import { agentBranch, pullBranch } from './bot.ts';

/** What closing a sent-on pull request needs from the dispatcher, read at call time (see ./push-review.ts). */
export interface PullEndHost {
  readonly config: DirectConfig;
  readonly forge: Forge;
  readonly jobs: Pick<JobStore, 'list' | 'persist' | 'remove'>;
  readonly logger: Logger;
  readonly now: () => number;
  issueKey(event: ForgeEvent): string;
}

/** The agent's pull request of a ticket that went to the planner: closed, and its waiting work dropped (see ./admission.ts). */
export class PullEnd {
  private readonly host: PullEndHost;

  constructor(host: PullEndHost) {
    this.host = host;
  }

  // A ticket was sent to the planner (an epic label): its original agent pull request is closed (the branch stays), because the slices
  // would build the same thing again, and its queued or waiting jobs other than the planner's go. A worker running on it is left alone.
  // Best effort; without forge access, or without an open pull request, nothing changes.
  async endOriginalPull(event: ForgeEvent, label: string): Promise<void> {
    if (!this.host.config.forgeAccess) return;
    const repository = event.repository.full_name;
    const number = event.issue.number;
    try {
      const pulls = await this.host.forge.listPulls(repository, { state: 'open', limit: 50 });
      const pr = (Array.isArray(pulls) ? pulls : []).find(
        (entry) => pullBranch(entry) === agentBranch(number) && entry.state === 'open',
      );
      if (!pr) return;
      if (isDry(this.host.config, repository)) {
        this.host.logger.error(
          'DRY RUN: pull request #' + pr.number + ' of #' + number + ' would be closed, the ticket went to ' + label,
        );
        return;
      }
      await this.host.forge.addComment(
        repository,
        pr.number,
        'ForgeHands: the ticket was sent to the planner to be split; this pull request is closed so that the slices do not build the same thing twice. Its work stays in the branch.',
        'pull',
      );
      await this.host.forge.closePull(repository, pr.number);
      const base = this.host.issueKey(event) + ':';
      let removed = 0;
      for (const job of this.host.jobs
        .list(true)
        .filter((entry) => entry.key.startsWith(base) && !this.host.config.epicLabels.has(entry.label))) {
        if (job.status === 'running') {
          this.host.logger.error(job.key + ' is running and is left alone, its ticket went to ' + label);
          continue;
        }
        if (job.status === 'queued' || job.status === 'waiting') {
          this.host.jobs.remove(job.id);
          removed += 1;
        }
      }
      if (removed) await this.host.jobs.persist(this.host.now());
    } catch (error) {
      this.host.logger.error(
        'could not end the pull request of #' + number + ' after it went to ' + label + ':',
        error.message,
      );
    }
  }
}
