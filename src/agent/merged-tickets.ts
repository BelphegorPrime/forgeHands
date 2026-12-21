import type { Forge } from '../forge/index.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { DirectConfig, Logger, PushEvent, ReleasePushEvent } from '../types.ts';
import { isReleasePush } from '../types.ts';
import { RELEASE_BRANCH } from '../utils/bot-rules.ts';
import { ticketKey } from '../utils/keys.ts';
import { issueOfBranch, pullBranch } from './bot.ts';
import { epicClosureHeld, holdEpicMergeClose } from './epic-close-hold.ts';
import type { RevertKeeper } from './revert-keeper.ts';
import type { TicketCleanup } from './ticket-cleanup.ts';
import type { WaitKeeper } from './wait-keeper.ts';

/** What closing the tickets of merged pull requests needs from the dispatcher, read at call time (see ./push-review.ts). */
export interface MergedTicketsHost {
  readonly config: DirectConfig;
  readonly forge: Forge;
  readonly jobs: JobLedger;
  readonly logger: Logger;
  readonly now: () => number;
  readonly waitKeeper: WaitKeeper;
  readonly revertKeeper: RevertKeeper;
  readonly ticketCleanup: TicketCleanup;
  noteTicket(ticket: string, patch: Parameters<JobLedger['noteTicket']>[1]): void;
}

// Whether the ledger saw the ticket closed after its pull request was merged at `mergedAt`.
export function closedSinceMerge(jobs: JobLedger, ticket: string, mergedAt: number): boolean {
  if (!Number.isFinite(mergedAt)) return false;
  return jobs
    .list()
    .some((job) => job.key.toLowerCase().startsWith(ticket + ':') && (job.closed_seen_at ?? 0) >= mergedAt);
}

/**
 * A human may merge an agent's pull request (for protected paths), and the ticket then stays open. These reads of the pushes to the default
 * branch close such tickets, so the work that waits for them starts.
 */
export class MergedTickets {
  private readonly host: MergedTicketsHost;

  constructor(host: MergedTicketsHost) {
    this.host = host;
  }

  // A pull request of an agent issue (branch ai/issue-<n>) that was merged by somebody else (a human, for protected paths) leaves its ticket
  // open, because the agents' pull request texts do not always say "Closes #n"; the tickets that wait for it then wait for ever. After a
  // push to the default branch, close the tickets whose agent pull request was merged into it. Closing sends the usual "issue closed"
  // event, which starts what waits. Best effort.
  async closeMergedTickets(event: PushEvent | ReleasePushEvent): Promise<number> {
    if (!this.host.config.forgeAccess) return 0;
    if (isReleasePush(event)) return this.closeMergedReverts(event);
    await this.host.waitKeeper.releaseFileWaitsNow();
    const repository = event.repository.full_name;
    let closed = 0;
    try {
      const pulls = await this.host.forge.listPulls(repository, { state: 'closed', sort: 'recentupdate', limit: 20 });
      for (const pr of Array.isArray(pulls) ? pulls : []) {
        const reverted = /^ai\/revert-(\d+)$/.exec(pullBranch(pr));
        if (
          reverted &&
          pr.merged &&
          (!event.repository.default_branch || !pr.base?.ref || pr.base.ref === event.repository.default_branch)
        ) {
          await this.host.revertKeeper.markRevertedMerge(repository, Number(reverted[1]), Number(pr.number));
          closed += (await this.host.revertKeeper.revertMerged(repository, pr, Number(reverted[1]))) ? 1 : 0;
          continue;
        }
        const issueNumber = issueOfBranch(pullBranch(pr));
        if (
          issueNumber === null ||
          !pr.merged ||
          (event.repository.default_branch && pr.base?.ref && pr.base.ref !== event.repository.default_branch)
        )
          continue;
        // A merged pull request whose change was reverted: its ticket is reopened by the revert, not closed again here.
        if (this.host.revertKeeper.revertOf(repository, Number(pr.number))) continue;
        const number = issueNumber;
        const issue = await this.host.forge.getIssue(repository, number).catch((error: unknown) => {
          if (!epicClosureHeld(this.host.config, repository)) throw error;
          this.host.logger.error(
            repository + '#' + number + ': holding merge-driven close; Epic classification unavailable',
          );
          return null;
        });
        if (issue && issue.state === 'closed' && !issue.pull_request) {
          await this.host.ticketCleanup.markClosed(ticketKey(repository, number));
          this.host.noteTicket(ticketKey(repository, number), { closed_seen_at: this.host.now() });
        }
        if (!issue || issue.state !== 'open' || issue.pull_request) continue;
        if (
          await holdEpicMergeClose(
            this.host.config,
            this.host.forge,
            this.host.jobs,
            repository,
            number,
            this.host.logger,
            issue,
          )
        )
          continue;
        // The ticket was seen closed after this merge: it is open again because somebody reopened it, which a later push must not undo.
        if (closedSinceMerge(this.host.jobs, ticketKey(repository, number), Date.parse(pr.merged_at as string)))
          continue;
        // A forge may refuse to close the ticket (Forgejo answers 412 while issues it depends on are open). That must neither stop the other
        // tickets of this pass nor repeat every push (and comment every time): the refusal is remembered for six hours.
        const ticket = ticketKey(repository, number);
        if ((this.host.ticketCleanup.closeRefused.get(ticket) || 0) > this.host.now()) continue;
        try {
          await this.host.forge.closeIssue(repository, number);
        } catch (error) {
          this.host.ticketCleanup.closeRefused.set(ticket, this.host.now() + 6 * 3600000);
          this.host.logger.error(
            'could not close #' +
              number +
              ' of ' +
              repository +
              ' (its pull request #' +
              pr.number +
              ' is merged), trying again in six hours:',
            error.message,
          );
          continue;
        }
        await this.host.forge.addComment(
          repository,
          number,
          'ForgeHands: closed, the pull request #' + pr.number + ' for this ticket is merged.',
          'issue',
        );
        await this.host.ticketCleanup.markClosed(ticket);
        this.host.noteTicket(ticket, { closed_seen_at: this.host.now() });
        this.host.noteTicket(ticket, {
          merged_at: Date.parse(pr.merged_at as string) || this.host.now(),
          merged_by: 'human',
        });
        closed += 1;
      }
    } catch (error) {
      this.host.logger.error('could not close the tickets of merged pull requests:', error.message);
    }
    return closed;
  }

  // A push to a release branch reads one thing: a revert (ai/revert-<n>) merged into that same branch, of a merge ForgeHands recorded on it.
  // Anything else on the branch (a merged agent pull request, a merge into the default branch) is left for the default branch push. A revert
  // whose record does not say the merge went to this branch counts for nothing. Best effort, as above.
  private async closeMergedReverts(event: ReleasePushEvent): Promise<number> {
    const repository = event.repository.full_name;
    const base = event.branch;
    if (!RELEASE_BRANCH.test(base)) return 0;
    let reverted = 0;
    try {
      const pulls = await this.host.forge.listPulls(repository, { state: 'closed', sort: 'recentupdate', limit: 20 });
      for (const pr of Array.isArray(pulls) ? pulls : []) {
        const revert = /^ai\/revert-(\d+)$/.exec(pullBranch(pr));
        if (!revert || !pr.merged || pr.base?.ref !== base) continue;
        const original = Number(revert[1]);
        if (!this.host.revertKeeper.mergedInto(repository, original, base, event.repository.default_branch)) continue;
        await this.host.revertKeeper.markRevertedMerge(repository, original, Number(pr.number));
        reverted += (await this.host.revertKeeper.revertMerged(repository, pr, original)) ? 1 : 0;
      }
    } catch (error) {
      this.host.logger.error(
        'could not read the reverts merged into ' + base + ' of ' + repository + ':',
        error.message,
      );
    }
    return reverted;
  }
}
