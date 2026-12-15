import { metrics } from '../metrics.ts';
import { mentionOf } from '../notify/index.ts';
import type { Forge } from '../forge/index.ts';
import type { Facts } from '../notify/texts.ts';
import type { JobStore } from '../store/jobs.ts';
import type { DirectConfig, ForgeEvent, Job, Json, Logger } from '../types.ts';
import { handOver, targetOf, type HandoverDeps } from './handover.ts';
import { ACTIVE_STATUSES } from './run-states.ts';

/** What the comment restarts and the planner answers need from the dispatcher, read at call time (see ./push-review.ts). */
export interface CommentRestartsHost {
  readonly config: DirectConfig;
  readonly forge: Forge;
  readonly jobs: Pick<JobStore, 'list' | 'note' | 'noted' | 'persist'>;
  readonly logger: Logger;
  readonly now: () => number;
  issueKey(event: ForgeEvent): string;
  enqueueOne(event: ForgeEvent): Promise<{ status: string }>;
  isPlannerLabel(label: string): boolean;
  tell(kind: string, event: ForgeEvent, facts?: Partial<Facts>): void;
  handoverDeps(): HandoverDeps;
}

// The sub-issues the planner run created: the dependencies that were not there when it started. A job without the snapshot (before it existed)
// counts the dependencies created after the run started, when the forge gives their creation time; without one, every dependency counts.
export function plannerSubIssues(planner: Job, dependencies: Json[]): Json[] {
  const before = planner.deps_before;
  if (Array.isArray(before)) return dependencies.filter((issue) => !before.includes(issue?.number));
  const started = planner.started;
  return dependencies.filter((issue) => {
    const created = typeof issue?.created_at === 'string' ? Date.parse(issue.created_at) : NaN;
    if (!started || Number.isNaN(created)) return true;
    return created >= started;
  });
}

// An answer that starts nothing is said once in the log and counted (forgehands_comment_ignored_total{reason}), so that a silent ignore is visible.
export function ignoredAnswer(logger: Logger, event: ForgeEvent, reason: string): string {
  metrics.inc('forgehands_comment_ignored_total', { reason });
  logger.error(
    event.repository.full_name +
      '#' +
      event.issue.number +
      ': ' +
      event.comment?.login +
      ' commented, not restarting the plan: ' +
      reason,
  );
  return reason;
}

/**
 * A human's comment restarts the run that ended last (COMMENT_RESTARTS), or answers a planner that asked its questions (PLAN_ANSWER_RESTARTS).
 * Both are capped per ticket and label, and each comment is used once.
 */
export class CommentRestarts {
  private readonly host: CommentRestartsHost;

  constructor(host: CommentRestartsHost) {
    this.host = host;
  }

  async onComment(event: ForgeEvent): Promise<string> {
    const human = this.host.config.humanLogin?.toLowerCase();
    if (!human || !event.comment || (!this.host.config.commentRestarts && !this.host.config.planAnswerRestarts))
      return 'comment_restarts_off';
    if (String(event.comment.login || '').toLowerCase() !== human) return 'not_the_human';
    if (!this.host.config.forgeAccess) return 'no_forge_access';
    const repository = event.repository.full_name;
    const ticket = this.host.issueKey(event);
    const commentKey = 'comment:' + ticket + '#' + event.comment.id;
    if (this.host.jobs.noted(commentKey)) return 'duplicate_comment';
    // The runs of the issue itself: a worker or planner label (kind issue). Round, review and epic runs are not restarted by a comment.
    const runs = this.host.jobs
      .list()
      .filter((job) => job.key.startsWith(ticket + ':') && this.host.config.routes.get(job.label)?.kind === 'issue');
    if (runs.some((job) => ACTIVE_STATUSES.has(job.status))) return 'run_active';
    const latest = runs.at(-1);
    // The run that ended last must have failed (any result) or been handed to the human; otherwise the comment may answer a planner (see planAnswer).
    if (!latest || (latest.status !== 'failed' && !latest.blocked_at)) return this.planAnswer(event, runs, commentKey);
    if (!this.host.config.commentRestarts) return 'comment_restarts_off';
    // Only now the forge is asked: the issue must be open and still carry the label of that run.
    let issue: Json;
    try {
      issue = await this.host.forge.getIssue(repository, event.issue.number);
    } catch (error) {
      this.host.logger.error('could not read #' + event.issue.number + ' after a comment:', error.message);
      return 'issue_unreadable';
    }
    if (!issue || issue.state !== 'open' || issue.pull_request) return 'not_open';
    const labels: string[] = (Array.isArray(issue.labels) ? issue.labels : [])
      .map((label: Json) => label?.name)
      .filter((name: unknown): name is string => typeof name === 'string');
    const label = latest.label;
    if (!labels.includes(label)) return 'label_gone';
    const now = this.host.now();
    const restarts = runs.filter((job) => job.label === label && job.event?.comment).length;
    if (restarts >= this.host.config.commentRestarts) {
      const noticeKey = 'limit:' + ticket + ':' + label;
      if (!this.host.jobs.noted(noticeKey)) {
        try {
          await this.commentLimit(event, label, restarts);
        } catch (error) {
          this.host.logger.error('could not write the notice of ' + ticket + ':', error.message);
          return 'notice_failed';
        }
        this.host.jobs.note(noticeKey, now);
      }
      this.host.jobs.note(commentKey, now);
      await this.host.jobs.persist(now);
      return 'restarts_used_up';
    }
    const result = await this.host.enqueueOne({
      ...event,
      type: 'issues.labeled',
      label,
      issue: { ...event.issue, labels },
    });
    if (result.status !== 'queued' && result.status !== 'waiting') return result.status;
    this.host.jobs.note(commentKey, now);
    await this.host.jobs.persist(now);
    metrics.inc('forgehands_comment_restarts_total');
    this.host.logger.error(
      repository + '#' + event.issue.number + ': ' + event.comment.login + ' commented, running ' + label + ' again',
    );
    return result.status;
  }

  // PLAN_ANSWER_RESTARTS: a planner that finished without sub-issues asked the operator questions (its prompt says so), and his comment answers
  // them: the planner starts again. Only when the newest run of a planner label is done, the issue is open and still carries that label, and it
  // has created no sub-issues: no dependency of the issue that was not there when the planner run started (Job.deps_before). Issues it blocks say
  // nothing about the planner and never stop an answer (see plannerCreated). A planner that is still running is not restarted (the active check in
  // onComment); an unreadable forge or an unclear answer means nothing happens. Once per comment, and at most N times per ticket and label, then one
  // notice on the issue. An answer that starts nothing after a finished planner is logged and counted (ignoredAnswer).
  async planAnswer(event: ForgeEvent, runs: Job[], commentKey: string): Promise<string> {
    const limit = this.host.config.planAnswerRestarts;
    if (!limit) return 'plan_answers_off';
    const repository = event.repository.full_name;
    const number = event.issue.number;
    const ticket = this.host.issueKey(event);
    const planner = runs.filter((job) => this.host.isPlannerLabel(job.label));
    const last = planner.at(-1);
    const label = last?.label;
    // No finished planner is the answer a comment has always got when nothing failed ('no_failed_run').
    if (!label || last!.status !== 'done') return 'no_failed_run';
    let issue: Json;
    let dependencies: unknown;
    try {
      issue = await this.host.forge.getIssue(repository, number);
      dependencies = await this.host.forge.dependencies(repository, number);
    } catch (error) {
      this.host.logger.error('could not read #' + number + ' after a comment, not restarting its plan:', error.message);
      return ignoredAnswer(this.host.logger, event, 'issue_unreadable');
    }
    if (!issue || issue.state !== 'open' || issue.pull_request)
      return ignoredAnswer(this.host.logger, event, 'not_open');
    const labels: string[] = (Array.isArray(issue.labels) ? issue.labels : [])
      .map((entry: Json) => entry?.name)
      .filter((name: unknown): name is string => typeof name === 'string');
    if (!labels.includes(label)) return ignoredAnswer(this.host.logger, event, 'label_gone');
    if (
      last?.result === 'plan_question' &&
      [this.host.config.blockedLabel, this.host.config.holdLabel, this.host.config.operatorLabel].some((name) =>
        labels.includes(name),
      )
    )
      return ignoredAnswer(this.host.logger, event, 'plan_stopped');
    // A read that does not give a list is unknown, and unknown means nothing happens.
    if (!Array.isArray(dependencies)) return ignoredAnswer(this.host.logger, event, 'links_unknown');
    if (plannerSubIssues(last!, dependencies).length) return ignoredAnswer(this.host.logger, event, 'has_sub_issues');
    const now = this.host.now();
    const restarts = planner.filter((job) => job.label === label && job.event?.plan_answer).length;
    if (restarts >= limit) {
      const noticeKey = 'planlimit:' + ticket + ':' + label;
      if (!this.host.jobs.noted(noticeKey)) {
        try {
          await this.planLimit(event, label, restarts);
        } catch (error) {
          this.host.logger.error('could not write the notice of ' + ticket + ':', error.message);
          return 'notice_failed';
        }
        this.host.jobs.note(noticeKey, now);
      }
      this.host.jobs.note(commentKey, now);
      await this.host.jobs.persist(now);
      return ignoredAnswer(this.host.logger, event, 'plan_answers_used_up');
    }
    // The comment is the trigger, not part of the run: the COMMENT_RESTARTS line and its count do not apply to it.
    const { comment: answer, ...rest } = event;
    const result = await this.host.enqueueOne({
      ...rest,
      type: 'issues.commented',
      label,
      plan_answer: true,
      issue: { ...event.issue, labels },
    });
    if (result.status !== 'queued' && result.status !== 'waiting') return result.status;
    this.host.jobs.note(commentKey, now);
    await this.host.jobs.persist(now);
    metrics.inc('forgehands_plan_answer_restarts_total');
    this.host.logger.error(
      repository +
        '#' +
        number +
        ': ' +
        answer!.login +
        ' commented on a plan without sub-issues, running ' +
        label +
        ' again',
    );
    return result.status;
  }

  // The notice that PLAN_ANSWER_RESTARTS is used up: one comment on the issue and a notification, as COMMENT_RESTARTS does.
  // It does not mark the ticket blocked: a blocked newest run is read as a failed one by onComment, and the answers would leave the plan path.
  async planLimit(event: ForgeEvent, label: string, restarts: number): Promise<void> {
    this.host.tell('blocked', event, { why: 'plan_answer_restarts' });
    await this.host.forge.addComment(
      event.repository.full_name,
      event.issue.number,
      mentionOf(this.host.config) +
        'ForgeHands: ' +
        label +
        ' was started again by answers ' +
        restarts +
        ' times already (PLAN_ANSWER_RESTARTS=' +
        this.host.config.planAnswerRestarts +
        '). Answers start no more runs of it; a human has to look at this issue.',
      'issue',
    );
  }

  // The notice that COMMENT_RESTARTS is used up: one comment on the issue, with the hand-over mention rules (HUMAN_MENTION) and a notification.
  async commentLimit(event: ForgeEvent, label: string, restarts: number): Promise<void> {
    await handOver(
      this.host.handoverDeps(),
      { ...targetOf(event), number: event.issue.number, pullRequest: false },
      'ForgeHands: ' +
        label +
        ' was started again by comments ' +
        restarts +
        ' times already (COMMENT_RESTARTS=' +
        this.host.config.commentRestarts +
        '). Comments start no more runs of it; a human has to look at this issue.',
      { reason: 'comment_restarts', label: false, strict: true },
    );
  }
}
