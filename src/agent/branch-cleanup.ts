// The branches of merged agent pull requests (ai/issue-<n>, ai/revert-<n>) are deleted by a sweep of the dispatch pass, every
// BRANCH_CLEANUP_MINUTES. The merge commit keeps the work, so the branch is only clutter; merges by a human are covered too.
import { isDry } from '../dry.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { Forge, PullRequest } from '../types/forge.ts';
import type { DirectConfig, Logger } from '../types.ts';
import { ticketKey } from '../utils/keys.ts';
import { issueOfBranch } from './bot.ts';

const REVERT_BRANCH = /^ai\/revert-\d+$/;
// At most this many deletions per sweep, and this many closed pull requests read per repository: a backlog drains over several sweeps.
const PER_SWEEP = 20;
const PAGE_SIZE = 50;
const PAGES = 2;

// What BranchCleanup reaches on the dispatcher, and nothing else. Read through the host on every call, so a test can swap the config or the forge.
export interface BranchCleanupHost {
  readonly config: DirectConfig;
  readonly forge: Forge;
  readonly jobs: Pick<JobLedger, 'list'>;
  readonly logger: Logger;
  readonly now: () => number;
}

export class BranchCleanup {
  private readonly host: BranchCleanupHost;
  // When the last sweep started; null until the first one.
  private lastSweep: number | null = null;

  constructor(host: BranchCleanupHost) {
    this.host = host;
  }

  // Deletes the branches of merged agent pull requests, when the interval has passed. Best effort: a failure is logged, the next sweep tries again.
  // Nothing in the ledger changes, so the pass has nothing to persist.
  async sweep(now: number): Promise<void> {
    const minutes = this.host.config.branchCleanupMinutes;
    if (!minutes || (this.lastSweep !== null && now - this.lastSweep < minutes * 60000)) return;
    this.lastSweep = now;
    const { forge } = this.host;
    if (!forge.removeBranch || !forge.pullsByHead) return;
    let deleted = 0;
    for (const repository of this.host.config.allowedRepos) {
      if (deleted >= PER_SWEEP) break;
      try {
        deleted += await this.sweepRepository(repository, deleted);
      } catch (error) {
        this.host.logger.error('branch cleanup of ' + repository + ' failed:', error.message);
      }
    }
  }

  // The closed pull requests of one repository that were merged, newest first, and their branches gone unless something still uses them.
  private async sweepRepository(repository: string, alreadyDeleted: number): Promise<number> {
    const merged: PullRequest[] = [];
    for (let page = 1; page <= PAGES; page += 1) {
      const pulls = await this.host.forge.listPulls(repository, {
        state: 'closed',
        limit: PAGE_SIZE,
        sort: 'recentupdate',
        page,
      });
      merged.push(...pulls.filter((pr) => pr.merged));
      if (pulls.length < PAGE_SIZE) break;
    }
    let deleted = 0;
    for (const pr of merged) {
      if (alreadyDeleted + deleted >= PER_SWEEP) break;
      try {
        if (await this.deleteIfUnused(repository, pr)) deleted += 1;
      } catch (error) {
        this.host.logger.error(
          'could not check the branch of pull request #' + pr.number + ' in ' + repository + ':',
          error.message,
        );
      }
    }
    if (deleted) await this.syncMirrors(repository);
    return deleted;
  }

  // A deletion does not reach a push mirror until the mirror pushes, so the mirrors of the repository are synced once after the deletions.
  // Best effort: a refused sync is logged and the mirror catches up on its own schedule. A dry run syncs nothing.
  private async syncMirrors(repository: string): Promise<void> {
    const { forge } = this.host;
    if (!forge.syncMirrors || isDry(this.host.config, repository)) return;
    try {
      await forge.syncMirrors(repository);
    } catch (error) {
      this.host.logger.error('could not sync the mirrors of ' + repository + ':', error.message);
    }
  }

  // The branch of one merged pull request goes when it is an agent branch of this repository, nothing open or queued still uses it, and its
  // ticket (for ai/issue-<n>) is closed. A fork's branch with the same name is somebody else's and is never touched.
  private async deleteIfUnused(repository: string, pr: PullRequest): Promise<boolean> {
    const branch = pr.head?.ref ?? '';
    const ticket = issueOfBranch(branch);
    if (ticket === null && !REVERT_BRANCH.test(branch)) return false;
    if ((pr.head?.repo?.full_name ?? '').toLowerCase() !== repository.toLowerCase()) return false;
    if (this.inUse(repository, pr.number, ticket)) return false;
    const forge = this.host.forge;
    const heads = await forge.pullsByHead!(repository, branch);
    if (heads.some((entry) => (entry as { state?: string }).state === 'open')) return false;
    if (ticket !== null) {
      const issue = await forge.getIssue(repository, ticket);
      if (issue?.state !== 'closed') return false;
    }
    if (isDry(this.host.config, repository)) {
      this.host.logger.error(
        'DRY RUN: branch ' +
          branch +
          ' of ' +
          repository +
          ' would be deleted (pull request #' +
          pr.number +
          ' is merged)',
      );
      return true;
    }
    const outcome = await forge.removeBranch!(repository, branch);
    this.host.logger.error(
      'branch ' +
        branch +
        ' of ' +
        repository +
        (outcome === 'gone' ? ' was gone already' : ' deleted') +
        ' (pull request #' +
        pr.number +
        ' is merged)',
    );
    return true;
  }

  // A job that is still running, queued or waiting on this pull request or on the ticket keeps the branch.
  private inUse(repository: string, pull: number, ticket: number | null): boolean {
    const name = repository.toLowerCase();
    const key = ticket === null ? null : ticketKey(name, ticket);
    return this.host.jobs
      .list()
      .some(
        (job) =>
          (job.status === 'running' || job.status === 'queued' || job.status === 'waiting') &&
          job.event.repository.full_name.toLowerCase() === name &&
          (job.event.pull_request?.number === pull || (key !== null && job.key.split(':')[0] === key)),
      );
  }
}
