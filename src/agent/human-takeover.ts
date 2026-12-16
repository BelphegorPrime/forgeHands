import { REVIEW_ESCALATE_LABEL } from '../types.ts';
import type { DirectConfig, ForgeEvent, Logger } from '../types.ts';
import type { Forge } from '../forge/index.ts';
import type { JobStore } from '../store/jobs.ts';
import { prKey } from '../utils/keys.ts';
import { ROUND_KINDS } from './run-states.ts';

/** What the human's action needs from the dispatcher, read at call time (see ./push-review.ts). */
export interface HumanTakeoverHost {
  readonly config: DirectConfig;
  readonly forge: Forge;
  readonly jobs: Pick<JobStore, 'list' | 'persist' | 'reviewRounds'>;
  readonly logger: Logger;
  readonly now: () => number;
  issueKey(event: ForgeEvent): string;
}

/** The human's own actions on a pull request, which start the review rounds again (see ./admission.ts). */
export class HumanTakeover {
  private readonly host: HumanTakeoverHost;

  constructor(host: HumanTakeoverHost) {
    this.host = host;
  }

  // The human acted on a pull request (set a label, pushed a commit: the CI run of his commit names him as sender): the follow-up rounds
  // so far no longer count, the pull request starts with a fresh budget, and a block set for used-up rounds comes off. Best effort.
  async humanTookOver(event: ForgeEvent): Promise<void> {
    const login = this.host.config.humanLogin?.toLowerCase();
    if (!login || !event.pull_request || event.sender?.login?.toLowerCase() !== login) return;
    const base = this.host.issueKey(event) + ':';
    const spent = this.host.jobs
      .list()
      .filter(
        (job) =>
          job.key.startsWith(base) && !job.round_reset && ROUND_KINDS.has(this.host.config.routes.get(job.label)?.kind),
      );
    const review = this.host.jobs.reviewRounds.get(prKey(event.repository.full_name, event.pull_request.number));
    const resetReview = Boolean(review?.previous || review?.escalation);
    if (review) {
      delete review.previous;
      delete review.escalation;
    }
    if (spent.length || resetReview) {
      for (const job of spent) job.round_reset = true;
      await this.host.jobs.persist(this.host.now());
      this.host.logger.error(
        this.host.issueKey(event) + ': ' + login + ' acted on the pull request, the rounds start again',
      );
    }
    // The block (BLOCKED_LABEL) has other causes than used-up rounds too (a review that ended twice without a verdict, an approval that was not
    // trusted, a failed run): none of them outlasts the human looking at the pull request, and a merge refuses while the label is on.
    if (!this.host.config.forgeAccess) return;
    try {
      const repository = event.repository.full_name;
      const labels = await this.host.forge.labelsOf(repository, event.pull_request.number);
      for (const label of labels || []) {
        if (label.name === this.host.config.blockedLabel || label.name === REVIEW_ESCALATE_LABEL)
          await this.host.forge.removeLabel(repository, event.pull_request.number, label);
      }
    } catch (error) {
      this.host.logger.error('could not lift the block of #' + event.pull_request.number + ':', error.message);
    }
  }
}
