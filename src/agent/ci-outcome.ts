import { isDry } from '../dry.ts';
import type { Forge } from '../forge/index.ts';
import type { Notifier } from '../notify/index.ts';
import type { Facts } from '../notify/texts.ts';
import type { JobLedger, JobStore } from '../store/jobs.ts';
import type { PullRequest } from '../types/forge.ts';
import type { DirectConfig, ForgeEvent, Job, Logger } from '../types.ts';
import { issueOfBranch } from './bot.ts';
import { type HandOverOptions, type HandoverDeps, handOver } from './handover.ts';
import { classifyCiStatuses, countInfraFailure, INFRA_RETRY_LIMIT } from './infra-failure.ts';
import type { Merger } from './merge.ts';
import type { RunLifecycle } from './run-lifecycle.ts';

/** What the CI outcome handlers need from the dispatcher, read at call time (see ./push-review.ts). */
export interface CiOutcomesHost {
  readonly config: DirectConfig;
  readonly forge: Forge;
  readonly jobs: Pick<JobStore, 'infraRetries' | 'persist'>;
  readonly logger: Logger;
  readonly now: () => number;
  readonly merger: Merger;
  readonly notifier: Notifier;
  readonly runLifecycle: RunLifecycle;
  issueKey(event: ForgeEvent): string;
  noteTicket(ticket: string, patch: Parameters<JobLedger['noteTicket']>[1]): void;
  roundLimit(event: ForgeEvent): number;
  handoverDeps(): HandoverDeps;
}

/**
 * What a CI outcome does to its ticket: a green or recovered commit starts the next step, an infrastructure failure is rerun or handed over,
 * and a run that used up its rounds is handed to a human. Each step reads the forge before it writes anything.
 */
export class CiOutcomes {
  private readonly host: CiOutcomesHost;

  constructor(host: CiOutcomesHost) {
    this.host = host;
  }

  async isStale(event: ForgeEvent): Promise<boolean> {
    if (!this.host.config.forgeAccess) return false;
    try {
      const pr = await this.host.forge.getPull(event.repository.full_name, event.pull_request!.number);
      // A pull request that closed meanwhile has nothing left to fix or review (Gitea's run event does not say whether it is open).
      if (pr?.state === 'closed' || pr?.merged === true) return true;
      // The same holds once its ticket is closed: a run would work on a ticket that is already done (#1540).
      if ((await this.closedTicket(event, pr)) !== 0) return true;
      return Boolean(pr?.head?.sha) && pr.head.sha !== event.ci!.commit_sha;
    } catch (error) {
      this.host.logger.error('could not read the head of #' + event.pull_request!.number + ':', error.message);
      return false;
    }
  }

  // The ticket of an agent pull request (branch ai/issue-<n>) when that ticket is closed, else 0. An unknown state counts as open, so a
  // forge that cannot answer does not stop a run. A branch the forge reports only as refs/pull/<n>/head has no ticket here.
  private async closedTicket(event: ForgeEvent, pr: PullRequest | undefined): Promise<number> {
    const ticket = issueOfBranch(pr?.head?.ref);
    if (ticket === null) return 0;
    try {
      const issue = await this.host.forge.getIssue(event.repository.full_name, ticket);
      return issue?.state === 'closed' ? ticket : 0;
    } catch (error) {
      this.host.logger.error('could not read the ticket #' + ticket + ':', error.message);
      return 0;
    }
  }

  // A CI job of a pull request whose ticket is closed is dropped (isStale), and with CLOSE_PULL_ON_CLOSED_TICKET the pull request is closed
  // too, so that the factory does not keep an open pull request for a finished ticket. Its branch stays. Best effort: a failure is logged.
  async endPullOfClosedTicket(event: ForgeEvent): Promise<void> {
    if (!this.host.config.forgeAccess || !this.host.config.closePullOnClosedTicket || !event.pull_request) return;
    const repository = event.repository.full_name;
    const number = event.pull_request.number;
    try {
      const pr = await this.host.forge.getPull(repository, number);
      if (pr?.state !== 'open' || pr.merged) return;
      const ticket = await this.closedTicket(event, pr);
      if (ticket === 0) return;
      if (isDry(this.host.config, repository)) {
        this.host.logger.error(
          'DRY RUN: pull request #' + number + ' would be closed, its ticket #' + ticket + ' is closed',
        );
        return;
      }
      await this.host.forge.addComment(
        repository,
        number,
        'ForgeHands: the ticket #' +
          ticket +
          ' is closed, so this pull request is closed too. Its work stays in the branch.',
        'pull',
      );
      await this.host.forge.closePull(repository, number);
      this.host.logger.error('closed pull request #' + number + ' of #' + ticket + ', its ticket is closed');
    } catch (error) {
      this.host.logger.error('could not close pull request #' + number + ' of a closed ticket:', error.message);
    }
  }

  // Forgejo sends one event per finished workflow run. All workflows of the commit have to be green: the combined commit
  // status says so (a repository without any workflow file needs no green run, see REVIEW_WITHOUT_CI). Without Forgejo access ForgeHands cannot tell and starts no review.
  async commitGreen(event: ForgeEvent): Promise<boolean> {
    if (!this.host.config.forgeAccess) {
      this.host.logger.error(
        'ci success of ' +
          this.host.issueKey(event) +
          ' ignored: FORGEJO_URL and FORGEJO_TOKEN are needed to check the commit status',
      );
      return false;
    }
    try {
      return Boolean(await this.host.merger.ciGreen(event.repository.full_name, event.ci!.commit_sha));
    } catch (error) {
      this.host.logger.error('commit status failed:', error.message);
      return false;
    }
  }

  // Is the commit of a failed CI run pending (a re-run is under way) or green? Then there is nothing to fix. Unknown counts as still red.
  async commitRecovered(event: ForgeEvent): Promise<boolean> {
    if (!this.host.config.forgeAccess) return false;
    try {
      const status = await this.host.forge.commitStatus(event.repository.full_name, event.ci!.commit_sha);
      return status?.state === 'pending' || status?.state === 'success';
    } catch (error) {
      this.host.logger.error('commit status failed:', error.message);
      return false;
    }
  }

  // A failed run whose failed checks name a timeout or a runner error is rerun up to INFRA_RETRY_LIMIT times per commit, then handed to a human once.
  // Null means the failure is not infrastructure (or cannot be told): a fix round starts as before. The status text is never stored or logged.
  async handleCiInfrastructure(event: ForgeEvent): Promise<{ status: string } | null> {
    if (!this.host.config.forgeAccess || !event.ci) return null;
    const repository = event.repository.full_name;
    const sha = event.ci.commit_sha;
    let statuses;
    try {
      statuses = (await this.host.forge.commitStatus(repository, sha))?.statuses ?? [];
    } catch (error) {
      this.host.logger.error('commit status failed:', error.message);
      return null;
    }
    if (!classifyCiStatuses(statuses)) return null;
    const key = repository + '@' + sha;
    const record = this.host.jobs.infraRetries.get(key) ?? {
      repository,
      sha,
      retries: 0,
      handed: false,
      at: this.host.now(),
    };
    if (record.handed) return { status: 'ci_infra' };
    const store = async (): Promise<void> => {
      this.host.jobs.infraRetries.set(key, record);
      try {
        await this.host.jobs.persist(this.host.now());
      } catch (error) {
        this.host.logger.error('persist failed:', error.message);
      }
    };
    if (record.retries < INFRA_RETRY_LIMIT && this.host.forge.rerunRun && event.ci.run_id !== null) {
      let rerun = false;
      try {
        await this.host.forge.rerunRun(repository, event.ci.run_id);
        rerun = true;
      } catch (error) {
        this.host.logger.error('could not rerun run ' + event.ci.run_id + ' of ' + repository + ':', error.message);
      }
      if (rerun) {
        record.retries += 1;
        record.at = this.host.now();
        countInfraFailure('ci');
        await store();
        return { status: 'ci_infra' };
      }
    }
    record.handed = true;
    record.at = this.host.now();
    await store();
    await this.markForHuman(
      event,
      'ForgeHands: CI failed on the infrastructure (a timeout or a runner error), not on the code, and the reruns are used up. A human has to look at the runner.',
      'infrastructure',
    );
    return { status: 'ci_infra' };
  }

  // The after-run round check lives in ./run-lifecycle.ts (see RunLifecycle.checkRoundsAfterRun).
  checkRoundsAfterRun(job: Job): Promise<void> {
    return this.host.runLifecycle.checkRoundsAfterRun(job);
  }

  // The rounds are used up: say so on the pull request and mark it for a human. Best effort, a failure is only logged.
  async roundsUsedUp(
    event: ForgeEvent,
    limitName: 'CONFLICT_ROUNDS' | 'MAX_ROUNDS' = 'MAX_ROUNDS',
    onMarked?: () => void,
  ): Promise<void> {
    if (limitName === 'CONFLICT_ROUNDS') {
      const limit = this.host.config.conflictRounds;
      const reason = limitName + '=' + limit;
      this.host.logger.error(
        this.host.issueKey(event) + ': ' + reason + ' used up, not starting another conflict round',
      );
      await this.markForHuman(
        event,
        'ForgeHands: ' + reason + ' is used up. A human has to resolve the conflict on this pull request now.',
        'rounds_used_up',
        { reason, of: limit },
        onMarked,
      );
      return;
    }
    const limit = this.host.roundLimit(event);
    this.host.logger.error(this.host.issueKey(event) + ': ' + limit + ' rounds used up, not starting another');
    await this.markForHuman(
      event,
      'ForgeHands: ' +
        limit +
        ' follow-up rounds for ' +
        (event.bot ? 'this dependency update' : 'issue #' + event.issue.number) +
        ' are used up. A human has to look at this pull request now.',
      'rounds_used_up',
    );
  }

  // Say why on the pull request (or, for an epic, on its issue) and label it for a human: handOver (handover.ts). Best effort.
  async markForHuman(
    event: ForgeEvent,
    text: string,
    reason = 'other',
    facts: Partial<Facts> = {},
    onMarked?: () => void,
    label?: HandOverOptions['label'],
  ): Promise<void> {
    await handOver(this.host.handoverDeps(), event, text, { reason, facts, onMarked, label });
  }
}
