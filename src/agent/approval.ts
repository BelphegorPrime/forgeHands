import type { Forge } from '../forge/index.ts';
import type { JobStore } from '../store/jobs.ts';
import type { DirectConfig, ForgeEvent, Logger } from '../types.ts';
import { prKey } from '../utils/keys.ts';
import type { Merger } from './merge.ts';

/** What an approval needs from the dispatcher, read at call time (see ./push-review.ts). */
export interface ApprovalHost {
  readonly config: DirectConfig;
  readonly forge: Forge;
  readonly jobs: Pick<JobStore, 'reviewRounds'>;
  readonly logger: Logger;
  readonly merger: Merger;
}

/** The reviewer's approval of a pull request: the merge check, after a verdict that may end a review streak (see ./merge.ts). */
export class Approval {
  private readonly host: ApprovalHost;

  constructor(host: ApprovalHost) {
    this.host = host;
  }

  // The reviewer approved the pull request (label): merge it when the operator's policy for the repository allows.
  async approve(event: ForgeEvent): Promise<string> {
    if (Array.isArray(event.previous_labels) && event.previous_labels.includes(this.host.config.approvedLabel)) {
      this.host.merger.report(event.repository.full_name, event.pull_request?.number ?? 0, 'already_approved', null);
      return 'already_approved';
    }
    const repository = event.repository.full_name;
    const number = event.pull_request?.number;
    if (number && this.host.jobs.reviewRounds.get(prKey(repository, number))?.previous) {
      // A verdict can end the streak even when merge policy or a label prevents the merge check.
      try {
        const pr = await this.host.forge.getPull(repository, number);
        if (pr?.state === 'open' && !pr.merged && pr.head?.sha)
          await this.host.merger.reviewOf(repository, number, pr.head.sha);
      } catch (error) {
        this.host.logger.error('could not check the review of #' + number + ':', error.message);
      }
    }
    return this.host.merger.handle(event);
  }
}
