import type { DryLog } from '../dry.ts';
import { createForgeWithAccess, type Forge } from '../forge/index.ts';
import { forgeTraits } from '../forge/traits.ts';
import type { DirectConfig, Fetch, ForgeEvent, Job, Logger } from '../types.ts';

/** What the same-commit review needs from the dispatcher, read at call time (see ./push-review.ts). */
export interface SameHeadReviewsHost {
  readonly config: DirectConfig;
  readonly forge: Forge;
  readonly send: Fetch;
  readonly dry: DryLog;
  readonly logger: Logger;
  enqueueOne(event: ForgeEvent, options?: { wake?: boolean }): Promise<{ status: string }>;
}

/**
 * A review of the same commit by another reviewer route: it pushes nothing, so the reviewers of one commit run side by side. It is only
 * queued when the pull request is still open at that commit and not blocked, and the reviewer is the agent that signed the request.
 */
export class SameHeadReviews {
  private readonly host: SameHeadReviewsHost;

  constructor(host: SameHeadReviewsHost) {
    this.host = host;
  }

  // The login of a token. The configured token uses the dispatcher's own forge; any other one gets a client of its own, so a failed
  // check is logged only when the caller wants it (the inbox scan asks for a fresh read and stays quiet).
  async forgeLoginForToken(
    token: string | undefined,
    { fresh = false, logFailure = true }: { fresh?: boolean; logFailure?: boolean } = {},
  ): Promise<string | undefined> {
    const { config } = this.host;
    const access = config.forgeAccess;
    if (!access || !token) return;
    try {
      const authenticated =
        !fresh && token === access.token
          ? this.host.forge
          : createForgeWithAccess(config, { ...access, token }, this.host.send, this.host.dry);
      return (await authenticated.agentLogin?.())?.trim().toLowerCase() || undefined;
    } catch (error) {
      if (logFailure) this.host.logger.error('could not resolve configured forge identity:', error.message);
    }
  }

  async enqueueSameHeadReview(job: Job, commentId: number): Promise<boolean> {
    const { config } = this.host;
    const label = job.round_finding?.route;
    const sha = job.round_start_head;
    const route = label ? config.routes.get(label) : undefined;
    if (!label || route?.kind !== 'ci_success' || !sha || !job.event.pull_request || !job.round_finding?.reviewer)
      return false;
    const login = await this.forgeLoginForToken(
      config.agentSecrets[route.forgejoTokenSecret ?? forgeTraits(config).tokenSecret],
    );
    if (!login || login !== job.round_finding?.reviewer) return false;
    const event: ForgeEvent = {
      ...job.event,
      type: 'ci.success',
      label,
      label_event: false,
      sender: { login: null },
      ci: { commit_sha: sha, status: 'success', run_id: null, workflow: '', html_url: null },
      same_head_review: { comment_id: commentId },
    };
    return (await this.host.enqueueOne(event)).status === 'queued';
  }

  async sameHeadReviewEligible(event: ForgeEvent): Promise<boolean> {
    const { config, forge, logger } = this.host;
    if (!config.forgeAccess || !event.pull_request || !event.ci) return false;
    const repo = event.repository.full_name;
    const number = event.pull_request.number;
    try {
      const pr = await forge.getPull(repo, number);
      if (pr?.state !== 'open' || pr.merged || pr.head?.sha !== event.ci.commit_sha) return false;
      const labels = await forge.labelsOf(repo, number);
      return Array.isArray(labels) && !labels.some((label) => label.name === config.blockedLabel);
    } catch (error) {
      logger.error('could not check same-head review eligibility for #' + number + ':', error.message);
      return false;
    }
  }
}
