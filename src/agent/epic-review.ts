import { isDry } from '../dry.ts';
import type { Forge } from '../forge/index.ts';
import { prepareReleasePlanReview } from '../release/plan-completion.ts';
import type { JobStore } from '../store/jobs.ts';
import type { DirectConfig, ForgeEvent, Json, Logger } from '../types.ts';
import { ticketKey } from '../utils/keys.ts';

/** What the epic review needs from the dispatcher, read at call time (see ./push-review.ts). */
export interface EpicReviewsHost {
  readonly config: DirectConfig;
  readonly forge: Forge;
  readonly jobs: Pick<JobStore, 'add' | 'list' | 'note' | 'noted' | 'persist'>;
  readonly logger: Logger;
  readonly now: () => number;
  issueKey(event: ForgeEvent): string;
  isEpic(repository: string, issue: Json): boolean;
  tick(): Promise<void>;
}

/**
 * The review of an epic once all its sub-issues are closed: a request by the human, or the last dependency closing, starts one review per
 * run. The review is verified against the forge first, so an unclear state starts nothing.
 */
export class EpicReviews {
  private readonly host: EpicReviewsHost;

  constructor(host: EpicReviewsHost) {
    this.host = host;
  }

  // All dependencies of the epic are closed: have it reviewed (and closed when its criteria are met). Once per run.
  async onEpicReviewRequest(event: ForgeEvent): Promise<string> {
    const human = this.host.config.humanLogin?.toLowerCase();
    if (
      event.type !== 'issues.commented' ||
      event.pull_request ||
      !human ||
      !event.comment?.id ||
      event.comment.login?.toLowerCase() !== human ||
      !this.host.config.forgeAccess ||
      !this.epicReviewRoute()
    )
      return 'ignored';
    const repository = event.repository.full_name;
    const number = event.issue.number;
    const commentKey = 'epic-review-request:' + this.host.issueKey(event) + '#' + event.comment.id;
    if (this.host.jobs.noted(commentKey) || this.epicReviewActive(repository, number)) return 'ignored';

    let epic: Json;
    let children: { number: number; title: string }[];
    let branch: string;
    let headSha: string;
    try {
      epic = await this.host.forge.getIssue(repository, number);
      if (!epic || epic.number !== number || !['open', 'closed'].includes(epic.state))
        throw new Error('invalid issue response');
      if (epic.state !== 'open' || epic.pull_request || epic.is_pull) return 'ignored';
      if (!Array.isArray(epic.labels) || epic.labels.some((label: Json) => typeof label?.name !== 'string'))
        throw new Error('invalid issue labels');
      if (
        !this.host.isEpic(repository, epic) ||
        epic.labels.some(
          (label: Json) => label.name === this.host.config.blockedLabel || label.name === this.host.config.holdLabel,
        )
      )
        return 'ignored';
      const dependencies = await this.host.forge.dependencies(repository, number);
      if (!Array.isArray(dependencies)) throw new Error('invalid dependency response');
      children = dependencies.map((issue) => {
        if (
          !Number.isSafeInteger(issue?.number) ||
          issue.number < 1 ||
          typeof issue.title !== 'string' ||
          !['open', 'closed'].includes(issue.state)
        ) {
          throw new Error('invalid dependency response');
        }
        return { number: issue.number, title: issue.title.slice(0, 200) };
      });
      if (dependencies.some((issue) => issue.state !== 'closed')) return 'ignored';
      const repo = await this.host.forge.getRepository?.(repository);
      if (typeof repo?.default_branch !== 'string' || !repo.default_branch.trim())
        throw new Error('missing default branch');
      branch = repo.default_branch;
      const tip = await this.host.forge.branchTip(repository, branch);
      if (typeof tip !== 'string' || !/^[0-9a-f]{40,64}$/.test(tip))
        throw new Error('missing or invalid default-branch commit');
      headSha = tip;
    } catch (error) {
      this.host.logger.error(
        'Could not verify epic review request for ' + repository + '#' + number + ':',
        (error as Error).message,
      );
      return 'ignored';
    }

    if (this.host.jobs.noted(commentKey) || this.epicReviewActive(repository, number)) return 'ignored';
    if (isDry(this.host.config, repository)) return 'dry_run';
    if (
      !(await this.startEpicReview({ ...event, repository: { ...event.repository, default_branch: branch } }, epic, {
        headSha,
        children,
      }))
    )
      return 'ignored';
    this.host.jobs.note(commentKey, this.host.now());
    await this.host.jobs.persist(this.host.now());
    this.host.tick().catch((error) => this.host.logger.error('dispatch failed:', error.message));
    return 'queued';
  }
  private epicReviewRoute(): string | undefined {
    return [...this.host.config.routes].find(([, entry]) => entry.kind === 'epic_done')?.[0];
  }
  private epicReviewActive(repository: string, number: number): boolean {
    const ticket = ticketKey(repository, number) + ':';
    return this.host.jobs
      .list(true)
      .some(
        (job) =>
          job.key.startsWith(ticket) &&
          (job.event.type === 'epic.done' || this.host.config.routes.get(job.label)?.kind === 'epic_done'),
      );
  }
  async startEpicReview(
    event: ForgeEvent,
    epic: Json,
    manual?: { headSha: string; children: { number: number; title: string }[] },
  ): Promise<boolean> {
    const route = this.epicReviewRoute();
    if (!route) return false;
    const repository = event.repository.full_name;
    const key = ticketKey(repository, epic.number) + ':' + route;
    if (this.epicReviewActive(repository, epic.number)) return false;
    let planReview: Awaited<ReturnType<typeof prepareReleasePlanReview>>;
    try {
      planReview = await prepareReleasePlanReview(this.host.config, this.host.forge, repository, epic);
    } catch {
      this.host.logger.error('Could not verify release-plan review prerequisites');
      return false;
    }
    if (planReview.status === 'blocked') {
      this.host.logger.error('Themed release plan review withheld: ' + planReview.reason);
      return false;
    }
    if (this.epicReviewActive(repository, epic.number)) return false;
    let children = planReview.status === 'prepared' ? planReview.children : (manual?.children ?? []);
    if (!manual && planReview.status !== 'prepared') {
      try {
        children = (await this.host.forge.dependencies(repository, epic.number)).map((issue: Json) => ({
          number: issue.number,
          title: String(issue.title || '').slice(0, 200),
        }));
      } catch (error) {
        this.host.logger.error('could not list the sub-issues of #' + epic.number + ':', error.message);
      }
      if (this.epicReviewActive(repository, epic.number)) return false;
    }
    this.host.jobs.add({
      key,
      label: route,
      status: 'queued',
      created: this.host.now(),
      event: {
        type: 'epic.done',
        source: this.host.forge.kind,
        action: 'dependencies_closed',
        label: route,
        repository:
          planReview.status === 'prepared'
            ? { ...event.repository, default_branch: planReview.branch }
            : event.repository,
        issue: {
          number: epic.number,
          title: String(epic.title || '').slice(0, 1000),
          body: String(epic.body || '').slice(0, 50000),
          html_url: epic.html_url || null,
          comments: epic.comments || 0,
          labels: (epic.labels || []).map((label: Json) => label.name),
        },
        epic: {
          children,
          ...(manual && { head_sha: manual.headSha }),
          ...(planReview.status === 'prepared' && {
            head_sha: planReview.head,
            release_plan_review: planReview.binding,
          }),
        },
        sender: event.sender,
      },
    });
    return true;
  }
}
