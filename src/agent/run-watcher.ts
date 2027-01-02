// A run that is going: its conversation is polled, and when it ends it is continued (stuck, timeout, paused), escalated, retried after an
// error or a quota, or reported, and the follow-up checks of what it left behind start.

import { isDry } from '../dry.ts';
import { forgeTraits } from '../forge/traits.ts';
import { known, metrics } from '../metrics.ts';
import { mentionOf } from '../notify/index.ts';
import type { Facts } from '../notify/texts.ts';
import { factoryOf } from '../runtime/config/factory-profiles.ts';
import { plannerRefusedLabels } from '../release/suggestion.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { Forge, Label } from '../types/forge.ts';
import type { DirectConfig, ForgeEvent, Job, Json, Logger, Route, TokenTotals } from '../types.ts';
import { TOKEN_FIELDS } from '../utils/usage.ts';
import { type AttemptUsage, parseAttemptUsage } from './attempt-usage.ts';
import { safeAudit } from './audit-context.ts';
import { issueOfBranch } from './bot.ts';
import type { BranchRefresher } from './branch-refresh.ts';
import type { CloneFailureReport, CloneTrialOutcome } from './clone-breaker.ts';
import type { DeliveryCheck } from './delivery.ts';
import type { EpicGaps } from './epic-gaps.ts';
import { routeWithin } from './factory-routes.ts';
import { isScopeApprovalJob } from './scope-routing.ts';
import {
  classifyPlannerInfraComment,
  classifyProviderError,
  countInfraFailure,
  detectCloneFailure,
  INFRA_RETRY_LIMIT,
  type InfraKind,
  PROVIDER_SILENCE_MS,
  retryInfra,
  silentModelMinutes,
} from './infra-failure.ts';
import type { InheritDeps } from './inherit-deps.ts';
import type { Nudger } from './nudge.ts';
import { finalPlannerComment, isPlannerQuestion } from './planner-comment.ts';
import type { ProviderBlocks } from './provider-blocks.ts';
import type { ProviderBreaker } from './provider-breaker.ts';
import { iterationLimitOf, iterationStep, visibleExtensionTarget } from './preflight.ts';
import { splitDepth as exhaustionSplitDepth } from './root-age.ts';
import type { RunHistory } from './run-history.ts';
import {
  conversationCost,
  ERROR_RETRY_DELAY_MS,
  ESCALATABLE,
  PAUSE_MESSAGE,
  RESUMABLE,
  RESUME_SETTLE_MS,
  ROUND_KINDS,
  ROUTE_KINDS,
  TERMINAL,
  TOKEN_TYPES,
  tokenUsage,
} from './run-states.ts';
import { auditSubject, auditTransitionId, latestDispatchEventId, type Scheduler } from './scheduler.ts';
import type { SecurityReview } from './security-review.ts';
import type { WaitKeeper } from './wait-keeper.ts';

// How long a tier whose provider failed is held back when its route has a fallback_to: its jobs start on the fallback route meanwhile, then
// the own tier is tried again (and held again if it still fails).
export const PROVIDER_FALLBACK_HOLD_MS = 15 * 60000;
// At most this many such moves per job; then the infrastructure retries apply (each of which starts on the own route and may fall back again).
export const PROVIDER_FALLBACK_LIMIT = 8;

// What RunWatcher reaches on the dispatcher, and nothing else: the dispatcher satisfies it structurally. Read through the host on every call,
// so that a test that swaps the config or a fake keeps working.
export interface RunWatcherHost {
  config: DirectConfig;
  jobs: JobLedger;
  forge: Forge;
  logger: Logger;
  now: () => number;
  cooldowns: Scheduler['cooldowns'];
  runHistory: Pick<RunHistory, 'capture'>;
  providerBreaker: Pick<ProviderBreaker, 'canStart' | 'reportFailure' | 'settle'>;
  // Records the block ForgeHands puts on a ticket when a provider's retries run out, so that it can be released once the tier recovers.
  providerBlocks: Pick<ProviderBlocks, 'record' | 'watermark'>;
  // The collaborators of a run that ends, each with only the calls this module makes.
  scheduler: Pick<Scheduler, 'earliestStart' | 'recordProviderHold'>;
  branchRefresher: Pick<BranchRefresher, 'checkBranchAfterRun'>;
  deliveryCheck: Pick<
    DeliveryCheck,
    | 'checkDelivery'
    | 'checkVerdict'
    | 'cloneHandback'
    | 'handleScopeHandback'
    | 'judgeRoundHead'
    | 'roundRebuttal'
    | 'runsTrial'
    | 'superseded'
    | 'trialOutcome'
  >;
  epicGaps: Pick<EpicGaps, 'afterReplan' | 'review'>;
  inheritDeps: Pick<InheritDeps, 'afterPlanner'>;
  nudger: Pick<Nudger, 'nudgeIfNoBranch'>;
  securityReview: Pick<SecurityReview, 'checkSecurityReview' | 'handOverAfterSecurity'>;
  waitKeeper: Pick<WaitKeeper, 'releaseFileWaits'>;
  api(method: string, path: string, body?: unknown, repository?: string, timeoutMs?: number): Promise<Response>;
  sendMessage(job: Job, text: string, timeoutMs?: number): Promise<void>;
  enqueue(input: ForgeEvent, options?: { wake?: boolean }): Promise<{ status: string }>;
  enqueueSameHeadReview(job: Job, commentId: number): Promise<boolean>;
  checkRoundsAfterRun(job: Job): Promise<void>;
  reportCloneFailure(report: CloneFailureReport, repository: string): Promise<boolean>;
  settleCloneTrial(conversation: string, outcome: CloneTrialOutcome): Promise<boolean>;
  markForHuman(
    event: ForgeEvent,
    text: string,
    reason?: string,
    facts?: Partial<Facts>,
    onMarked?: () => void,
  ): Promise<void>;
  tell(kind: string, event: ForgeEvent, facts?: Partial<Facts>): void;
  noteTicket(ticket: string, patch: Parameters<JobLedger['noteTicket']>[1]): void;
  issueKey(event: ForgeEvent): string;
  route(label: string): Route;
  tierOf(job: Job): string | undefined;
  escalationTarget(job: Job): Route | undefined;
  isPlannerLabel(label: string): boolean;
  plannerWorkerLabel(planner: Job): string | undefined;
  plannerReturnedToWorker(job: Job): boolean;
}

export class RunWatcher {
  host: RunWatcherHost;

  constructor(host: RunWatcherHost) {
    this.host = host;
  }

  // A requeue of a failed run is one retry event. Its ordinal is the sum of the counters that a retry moves, read after the increment, so
  // each retry of the job has its own attempt id; the store refuses a repeat of the same ordinal.
  private auditRetry(job: Job): void {
    try {
      const subject = auditSubject(job);
      if (!subject) return;
      const ordinal = (job.error_retry || 0) + (job.infra_retry || 0) + (job.rate_limited || 0);
      const target =
        subject.pullRequest !== undefined ? { pullRequest: subject.pullRequest } : { issue: subject.issue };
      const causationId = latestDispatchEventId(this.host.jobs, job);
      safeAudit(
        this.host.jobs,
        {
          sourceKey: {
            producer: 'forgehands',
            repository: subject.repository,
            attemptId: auditTransitionId(job, 'r' + ordinal),
            ...target,
          },
          correlationId: subject.correlationId,
          ...(causationId !== undefined ? { causationId } : {}),
          repository: subject.repository,
          ...target,
          attemptId: auditTransitionId(job, 'r' + ordinal),
          scope: subject.scope,
          actor: 'system',
          source: 'forgehands',
          type: 'retry',
          outcome: 'accepted',
          reasonCode: 'retry',
          occurredAt: this.host.now(),
        },
        this.host.logger,
      );
    } catch {
      // The audit never changes a retry or a terminal state: a failed read or write is only logged.
      this.host.logger.error('audit record failed');
    }
  }

  // The terminal status of a job as one state event. The attempt id names the status only, so a second arrival at the same status is refused.
  private auditState(job: Job): void {
    try {
      if (job.status !== 'done' && job.status !== 'failed') return;
      const subject = auditSubject(job);
      if (!subject) return;
      const target =
        subject.pullRequest !== undefined ? { pullRequest: subject.pullRequest } : { issue: subject.issue };
      safeAudit(
        this.host.jobs,
        {
          sourceKey: {
            producer: 'forgehands',
            repository: subject.repository,
            attemptId: auditTransitionId(job, job.status),
            ...target,
          },
          correlationId: subject.correlationId,
          repository: subject.repository,
          ...target,
          attemptId: auditTransitionId(job, job.status),
          scope: subject.scope,
          actor: 'system',
          source: 'forgehands',
          type: 'state',
          outcome: 'observed',
          reasonCode: job.status === 'done' ? 'completed' : 'failed',
          occurredAt: this.host.now(),
        },
        this.host.logger,
      );
    } catch {
      // The audit never changes a retry or a terminal state: a failed read or write is only logged.
      this.host.logger.error('audit record failed');
    }
  }

  // How long (ms) until the quota is back, when the run ended with a rate limit error; null for any other failure.
  // The error a run ended with, from its last events: whether the model was out of quota (and, when the gateway says, for how long), or
  // whether the agent reached its iteration limit. Null when there is no error event or it cannot be read.
  async lastError(job: Job): Promise<{ code: string; rateLimited: boolean; waitMs: number | null } | null> {
    try {
      const response = await this.host.api(
        'GET',
        '/api/conversations/' +
          encodeURIComponent(job.conversation_id!) +
          '/events/search?limit=10&sort_order=TIMESTAMP_DESC',
      );
      if (!response.ok) return null;
      const items = ((await response.json()) as Json)?.items || [];
      const errors = items.filter((item: Json) => item?.kind === 'ConversationErrorEvent');
      for (const item of errors) {
        const detail = String(item.detail || '');
        let seconds = Number(
          item.retry_after ?? item.classification?.retry_after ?? /"retry_after"\s*:\s*(\d+)/.exec(detail)?.[1],
        );
        const after = /reset(?:s)? after\s+(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i.exec(detail);
        const days = /resets? in\s+(\d+)\s*days?/i.exec(detail);
        const words = after
          ? Number(after[1] || 0) * 3600 + Number(after[2] || 0) * 60 + Number(after[3] || 0)
          : days
            ? Number(days[1]) * 86400
            : 0;
        if (!(seconds > 0) && words >= 60) seconds = words;
        if (
          item.code === 'LLMRateLimitError' ||
          item.classification?.kind === 'rate_limit' ||
          seconds > 0 ||
          /rate[ _-]?limit/i.test(detail)
        ) {
          return {
            code: String(item.code || 'LLMRateLimitError'),
            rateLimited: true,
            waitMs: seconds > 0 ? seconds * 1000 : null,
          };
        }
      }
      return errors.length ? { code: String(errors[0].code || ''), rateLimited: false, waitMs: null } : null;
    } catch (error) {
      this.host.logger.error('could not read the error of ' + job.key + ':', error.message);
      return null;
    }
  }

  async captureHistory(job: Job, state: string, now: number, outcome?: Promise<string | undefined>): Promise<void> {
    if (!this.host.config.runHistory || !job.conversation_id?.trim()) return;
    const event = job.event;
    const kind = this.host.config.routes.get(job.label)?.kind ?? 'issue';
    const repository = event.repository.full_name;
    let issue = event.issue.number;
    let pr = event.pull_request?.number;
    // The main-red event carries the original PR number in its synthetic issue. Only the exact recorded merge can identify a ticket.
    if (kind === 'main_red') {
      pr = issue;
      const merge = this.host.jobs.merges.find(
        (entry) =>
          entry.repository.toLowerCase() === repository.toLowerCase() &&
          entry.number === pr &&
          entry.sha === event.ci?.commit_sha,
      );
      const ticket = issueOfBranch(merge?.branch ?? '') ?? 0;
      if (Number.isSafeInteger(ticket) && ticket > 0) issue = ticket;
    }
    await this.host.runHistory.capture(
      {
        repository,
        issue,
        pr,
        label: job.label,
        kind,
        tier: this.host.tierOf(job),
        started: job.started,
        finished: now,
        result: state,
        conversationId: job.conversation_id,
      },
      { metadataOnly: state === 'deleted', outcome },
    ).stored;
  }

  // A run ended for good (not queued again): count it by kind and end state and time it.
  async runEnded(job: Job, state: string, now: number, outcome?: Promise<string | undefined>): Promise<void> {
    await this.captureHistory(job, state, now, outcome);
    const kind = this.host.config.routes.get(job.label)?.kind || 'issue';
    metrics.inc('forgehands_runs_finished_total', {
      kind,
      state: known(state, ['finished', 'error', 'stuck', 'deleted', 'paused', 'timeout']),
    });
    if (job.started) metrics.observe({ kind }, Math.max(0, now - job.started) / 1000);
    this.tierRunEnded(job, state);
  }

  // The same end, counted per repository and the tier the run really ran on (fallback and escalation included).
  tierRunEnded(job: Job, state: string): void {
    const tiers = new Set([...this.host.config.routes.values()].map((route) => route.tier));
    metrics.inc('forgehands_tier_runs_total', {
      repository: known(String(job.event?.repository?.full_name).toLowerCase(), this.host.config.allowedRepos),
      tier: known(this.host.tierOf(job), tiers),
      result: known(state, ['finished', 'max_iterations', 'error', 'stuck', 'timeout', 'no_delivery']),
    });
  }

  finishAttempt(
    job: Job,
    reason: string,
    now: number,
    usage: AttemptUsage | null,
    infrastructureKind: string | null = null,
    conversationId = job.conversation_id,
  ): void {
    if (conversationId === undefined) return;
    this.host.jobs.updateAttempt(job.key, conversationId, {
      finishedAt: now,
      terminalReason: reason,
      infrastructureKind,
      ...(usage ?? {}),
    });
  }

  private async silentModel(job: Job, now: number): Promise<number | null> {
    const start = job.resumed_at ?? job.started ?? now;
    if (!job.conversation_id || start + PROVIDER_SILENCE_MS > now) return null;
    const path = '/api/conversations/' + encodeURIComponent(job.conversation_id);
    const repository = job.event.repository.full_name;
    try {
      const response = await this.host.api(
        'GET',
        path + '/events/search?limit=10&sort_order=TIMESTAMP_DESC',
        undefined,
        repository,
      );
      if (!response.ok) return null;
      const items = ((await response.json()) as Json)?.items;
      if (!Array.isArray(items)) return null;
      // Only a genuinely empty list can establish silence without a valid event timestamp.
      if (
        items.length &&
        (!items[0] ||
          typeof items[0].kind !== 'string' ||
          typeof items[0].timestamp !== 'string' ||
          !Number.isFinite(Date.parse(items[0].timestamp)))
      )
        return null;
      return silentModelMinutes(items, start, now);
    } catch (error) {
      this.host.logger.error(job.key + ': could not read the events of a possibly silent model:', error.message);
      return null;
    }
  }

  async poll(job: Job, now: number): Promise<boolean> {
    // A continued run whose run call was not answered yet: the message is in its conversation already, so only the run call is repeated.
    // Past the run timeout the continuation is given up and the run counts as timed out, without a second message.
    if (job.resume_pending) {
      if (job.resumed_at! + this.host.config.maxRunMs >= now) {
        await this.startResumed(job);
        return true;
      }
      delete job.resume_pending;
      // A continuation of a pause that never got its run call ends as paused: it is handed over, never split.
      return this.failed(job, job.resumed_from === 'paused' ? 'paused' : 'timeout', now);
    }
    let state: string | null = null;
    let usageChanged = false;
    let attemptUsage: AttemptUsage | null = null;
    try {
      const response = await this.host.api('GET', '/api/conversations/' + encodeURIComponent(job.conversation_id!));
      if (response.status === 404) state = 'deleted';
      else if (response.ok) {
        const data = (await response.json()) as Json;
        state = data.execution_status || data.status;
        const cost = conversationCost(data);
        if (cost !== null) {
          const checkpoint = job.cost_seen !== undefined;
          if (job.cost !== cost || checkpoint) {
            job.cost = cost;
            delete job.cost_seen;
            usageChanged = true;
          }
        }
        const usage = tokenUsage(data);
        if (usage && this.observeTokens(job, usage)) usageChanged = true;
        attemptUsage = parseAttemptUsage(data);
      }
    } catch (error) {
      this.host.logger.error('polling ' + job.key + ' failed:', error.message);
    }
    const kind = this.host.config.routes.get(job.label)?.kind;
    const finishedReview =
      state === 'finished' && (kind === 'ci_success' || kind === 'sensitive_review' || kind === 'epic_done');
    const error = state === 'error' || finishedReview ? await this.lastError(job) : null;
    if (state === 'error') {
      // The model ran out of quota (the gateway answers with a rate limit, mostly with the time until it resets): not the ticket's fault
      // and no reason to call a human. Hold the tier back until then (at most QUOTA_HOLD_MAX_HOURS, 15 minutes when the gateway gives no
      // time) and run this job again afterwards; give up only when the quota has been out for QUOTA_GIVE_UP_HOURS.
      if (error?.rateLimited) {
        const since = job.rate_limited_since || now;
        if (now - since < this.host.config.quotaGiveUpMs) {
          const wait = Math.min(Math.max(error.waitMs ?? 15 * 60000, 60000), this.host.config.quotaHoldMaxMs);
          const until = now + wait;
          this.countTokens(job);
          await this.settleTrial(job, 'error');
          this.host.cooldowns.set(this.host.tierOf(job) ?? this.host.route(job.label).tier, until);
          this.host.logger.error(
            'model quota used up for ' + job.key + ', trying again after ' + new Date(until).toISOString(),
          );
          // The job may start again as soon as one of the routes it can run on is free: its own (or escalated) route, or that route's fallback.
          const next = this.host.scheduler.earliestStart(job, now);
          await this.captureHistory(job, state, now, Promise.resolve('rate_limited'));
          this.finishAttempt(job, 'rate_limited', now, attemptUsage);
          Object.assign(job, {
            status: 'queued',
            started: undefined,
            fell_back: undefined,
            conversation_id: undefined,
            next_try: next,
            rate_limited: (job.rate_limited || 0) + 1,
            rate_limited_since: since,
            retry_at: next,
          });
          this.auditRetry(job);
          return true;
        }
      }
      // The agent reached its iteration limit: OpenHands reports that as an error, but running it again does the same. It is a ticket that
      // is too big (see reportFailure and SPLIT_LABEL), not an error that passes.
      if (error?.code === 'MaxIterationsReached') state = 'max_iterations';
    }
    if ((state === 'error' || finishedReview) && !error?.rateLimited) {
      const clone = await detectCloneFailure(this.host, job);
      const infra = clone ? 'clone' : classifyProviderError(error?.code) ? 'provider' : null;
      if (infra) {
        this.countTokens(job);
        await this.settleTrial(job, 'error');
        await this.requeueInfra(job, infra, kind, attemptUsage, now);
        return true;
      }
    }
    // An error ends a run for reasons that often pass (a failing model call, a restart of OpenHands): start it once more, after a pause.
    if (state === 'error' && (job.error_retry || 0) < this.host.config.errorRetries) {
      this.countTokens(job);
      await this.settleTrial(job, 'error');
      this.host.logger.error(job.key + ' ended with an error, running it once more');
      metrics.inc('forgehands_error_retries_total');
      await this.captureHistory(job, state, now);
      this.finishAttempt(job, 'error', now, attemptUsage);
      Object.assign(job, {
        status: 'queued',
        started: undefined,
        conversation_id: undefined,
        finished: undefined,
        result: undefined,
        error_retry: (job.error_retry || 0) + 1,
        next_try: now + ERROR_RETRY_DELAY_MS,
        retry_at: now + ERROR_RETRY_DELAY_MS,
      });
      this.auditRetry(job);
      return true;
    }
    if (state !== null && TERMINAL.has(state)) {
      // A run continued a moment ago may still be reported in the state it stopped in: that is not news yet.
      if (job.resumed_from === state && now - job.resumed_at! < RESUME_SETTLE_MS) return usageChanged;
      const countedTokens = this.countTokens(job);
      // A pause the operator wants is not resumed: the ticket is closed or its trigger label is gone (see pauseStop). Such a run ends as it is
      // (no split, no hand-over, no new branch update), and the operator's stop is the one thing ForgeHands does not fight.
      let stopped: string | null = null;
      if (state === 'paused' && (job.pause_resumes || 0) < this.host.config.pauseResumes) {
        try {
          stopped = await this.pauseStop(job);
        } catch (error) {
          this.host.logger.error(
            'could not read ' + job.key + ' to see whether it was stopped, trying again:',
            error.message,
          );
          return usageChanged || countedTokens;
        }
      }
      if (stopped) {
        this.finishAttempt(job, state, now, attemptUsage);
        Object.assign(job, { status: 'failed', result: state, finished: now });
        this.auditState(job);
        this.host.logger.error(job.key + ': paused, ' + stopped + ': not resumed');
        await this.runEnded(job, state, now);
        await this.settleTrial(job, state);
        await this.host.waitKeeper.releaseFileWaits();
        return true;
      }
      if (await this.resume(job, state, now)) return true;
      const providerTier = this.host.tierOf(job);
      if (state === 'finished' && providerTier && job.conversation_id && !error)
        await this.host.providerBreaker.settle(providerTier, job.conversation_id, true);
      Object.assign(job, { status: state === 'finished' ? 'done' : 'failed', result: state, finished: now });
      this.auditState(job);
      const conversationId = job.conversation_id;
      const deliveryRetry = job.delivery_retry;
      let plannerAttemptFinalized = false;
      let infrastructureKind: string | null = null;
      // Enrichment can record the dispatcher outcome, but the provider's terminal metadata must be durable first.
      let setOutcome: ((value: string | undefined) => void) | undefined;
      const outcome = this.host.config.runHistory
        ? new Promise<string | undefined>((resolve) => {
            setOutcome = resolve;
          })
        : undefined;
      // Delivery checks can classify a finished run as no_delivery or clear its conversation before a retry.
      try {
        await this.runEnded(job, state, now, outcome);
        await this.host.branchRefresher.checkBranchAfterRun(job);
        await this.host.waitKeeper.releaseFileWaits();
        const done = this.host.config.routes.get(job.label)?.kind;
        const decision = isScopeApprovalJob(job);
        // A run that ended because the checkout could not be cloned reports it in a comment: the job waits for a later attempt instead of being
        // escalated or reported (see clone-handback.ts). A confirmed report beats both the escalation and the failure notice.
        if (
          (done === 'pull_request' || (state !== 'finished' && state !== 'error')) &&
          (await this.host.deliveryCheck.cloneHandback(job))
        ) {
          infrastructureKind = 'clone';
          return true;
        }
        // An issue run that finished settles the trial in checkDelivery; every other end settles it here, before a branch below clears the conversation.
        if (done !== 'issue' || state !== 'finished') await this.settleTrial(job, state);
        // A scope approval has no planner outcome, delivery check or fallback: its decision is read from its persisted job by a later pass.
        if (decision) {
          if (state !== 'finished')
            this.host.logger.error(job.key + ': the scope approval ended as ' + state + ', no planner outcome');
        } else if (done === 'ci_success') await this.host.deliveryCheck.checkVerdict(job);
        else if (done === 'sensitive_review') {
          if (state === 'finished') await this.host.securityReview.checkSecurityReview(job);
          else await this.host.securityReview.handOverAfterSecurity(job);
        } else if (done === 'pull_request' && (await this.host.deliveryCheck.handleScopeHandback(job))) {
          return true;
        } else if (state !== 'finished') {
          if (!(await this.escalateFailure(job, state))) await this.reportFailure(job, state);
        } else if (done === 'issue') {
          if (
            await this.handlePlannerCompletion(job, now, (reason, infra) => {
              infrastructureKind = infra;
              this.finishAttempt(job, reason, now, attemptUsage, infra, conversationId);
              plannerAttemptFinalized = true;
            })
          )
            return true;
          await this.host.deliveryCheck.checkDelivery(job);
        } else if (done === 'pull_request') {
          if ((await this.host.deliveryCheck.judgeRoundHead(job)) === 'unchanged') await this.roundWithoutCommit(job);
          else await this.host.checkRoundsAfterRun(job);
        } else if (done === 'epic_done') await this.host.epicGaps.review(job);
        // A replan run of an epic (EPIC_GAP_REPLAN) that ended: its sub-issues decide whether the epic waits, is reviewed once more, or goes to a human.
        if (done === 'issue' && !decision) await this.host.inheritDeps.afterPlanner(job);
        if (!decision) await this.host.epicGaps.afterReplan(job, now);
      } finally {
        const noDelivery = job.result === 'no_delivery' || job.delivery_retry !== deliveryRetry;
        setOutcome?.(
          noDelivery
            ? 'no_delivery'
            : infrastructureKind
              ? 'infrastructure: ' + infrastructureKind
              : job.result === 'handback'
                ? 'handback'
                : undefined,
        );
        if (!plannerAttemptFinalized)
          this.finishAttempt(
            job,
            noDelivery ? 'no_delivery' : state,
            now,
            attemptUsage,
            infrastructureKind,
            conversationId,
          );
      }
      return true;
    }
    if (state === 'running') {
      const silent = await this.silentModel(job, now);
      if (silent !== null) {
        // Pausing is best effort: a provider retry is more useful than a conversation that may still spend the slot.
        try {
          await this.host.api(
            'POST',
            '/api/conversations/' + encodeURIComponent(job.conversation_id!) + '/pause',
            undefined,
            job.event.repository.full_name,
          );
        } catch (error) {
          this.host.logger.error('could not pause silent ' + job.key + ':', error.message);
        }
        this.countTokens(job);
        await this.settleTrial(job, 'error');
        await this.requeueInfra(job, 'provider', kind, attemptUsage, now, silent);
        return true;
      }
    }
    // A running worker that has used much of its iteration limit without a branch is nudged (NUDGE_AT_PERCENT).
    if (state === 'running' && (await this.host.nudger.nudgeIfNoBranch(job, now))) return true;
    // Free the slot of a run that never ends; the conversation itself is left alone unless the run is continued (see resume).
    // A continued run counts its timeout from the continuation.
    if (job.started && (job.resumed_at ?? job.started) + this.host.config.maxRunMs < now) {
      this.countTokens(job);
      if (await this.resume(job, 'timeout', now)) return true;
      return this.failed(job, 'timeout', now, attemptUsage);
    }
    return usageChanged;
  }

  private async requeueInfra(
    job: Job,
    infra: InfraKind,
    kind: string | undefined,
    attemptUsage: AttemptUsage | null,
    now: number,
    silentMinutes?: number,
  ): Promise<void> {
    await this.captureHistory(
      job,
      silentMinutes === undefined ? 'error' : 'interrupted',
      now,
      Promise.resolve('infrastructure: ' + infra),
    );
    if (silentMinutes !== undefined) {
      this.host.logger.error(
        job.key + ': model silent for ' + silentMinutes + ' minutes, treated as a provider failure',
      );
    }
    if (infra === 'provider' && job.conversation_id) {
      const tier = this.host.tierOf(job);
      if (tier) {
        const breaker = this.host.providerBreaker;
        await breaker.settle(tier, job.conversation_id, false);
        await breaker.reportFailure(tier, job.conversation_id);
        if (!breaker.canStart(tier)) {
          if (silentMinutes !== undefined) countInfraFailure('provider');
          this.finishAttempt(job, 'error', now, attemptUsage, infra);
          Object.assign(job, {
            status: 'queued',
            started: undefined,
            fell_back: undefined,
            conversation_id: undefined,
            finished: undefined,
            result: undefined,
            next_try: undefined,
            retry_at: undefined,
          });
          return;
        }
      }
    }
    // The provider of the job's own tier failed and its route has a fallback_to whose tier is not held: hold the own tier like a quota
    // hold and start the job again at once, on the fallback route (effectiveRoute), without spending an infrastructure retry.
    const base =
      infra === 'provider'
        ? routeWithin(
            this.host.config,
            job.event.repository.full_name,
            this.host.escalationTarget?.(job) ?? this.host.config.routes.get(job.label),
          )
        : undefined;
    const fallback = base?.fallbackTo ? this.host.config.routes.get(base.fallbackTo) : undefined;
    if (
      infra === 'provider' &&
      !job.fell_back &&
      (job.provider_fallbacks || 0) < PROVIDER_FALLBACK_LIMIT &&
      base &&
      fallback &&
      fallback.tier !== base.tier &&
      this.host.providerBreaker.canStart(fallback.tier) &&
      (this.host.cooldowns.get(fallback.tier) || 0) <= now
    ) {
      const until = now + PROVIDER_FALLBACK_HOLD_MS;
      this.host.scheduler.recordProviderHold(base.tier, now, until);
      this.host.cooldowns.set(base.tier, Math.max(this.host.cooldowns.get(base.tier) || 0, until));
      this.host.logger.error(
        job.key +
          ': provider of tier ' +
          base.tier +
          ' failed, holding it until ' +
          new Date(until).toISOString() +
          ' and starting on ' +
          base.fallbackTo,
      );
      metrics.inc('forgehands_provider_fallbacks_total');
      if (silentMinutes !== undefined) countInfraFailure('provider');
      this.finishAttempt(job, 'error', now, attemptUsage, infra);
      Object.assign(job, {
        status: 'queued',
        started: undefined,
        fell_back: undefined,
        conversation_id: undefined,
        finished: undefined,
        result: undefined,
        next_try: now,
        retry_at: now,
        provider_fallbacks: (job.provider_fallbacks || 0) + 1,
      });
      return;
    }
    // The helper owns the retry decision and clears the conversation on success.
    const conversationId = job.conversation_id;
    if (await retryInfra(this.host, job, infra, now)) {
      this.auditRetry(job);
      this.finishAttempt(job, 'error', now, attemptUsage, infra, conversationId);
      this.host.logger.error(
        job.key + ': ' + infra + ' infrastructure failure, retrying after ' + new Date(job.next_try!).toISOString(),
      );
    } else {
      this.finishAttempt(job, 'error', now, attemptUsage, infra);
      Object.assign(job, { status: 'failed', result: 'error', finished: now });
      this.auditState(job);
      await this.host.jobs.persist(now);
      if (job.infra_retry === INFRA_RETRY_LIMIT + 1 || infra === 'provider') {
        const message =
          kind === 'epic_done'
            ? 'ForgeHands: the epic could not be checked because of an infrastructure failure and the retries are used up; criteria below are not assessed.'
            : kind === 'ci_success' || kind === 'sensitive_review'
              ? 'ForgeHands: the pull request could not be checked: infrastructure (' + infra + ') retries are used up.'
              : 'ForgeHands: the run could not finish because of an infrastructure failure (' +
                infra +
                ') and the retries are used up.';
        // The block is recorded with its tier, and only when this hand-over itself added the blocked label (see ProviderBlocks.record).
        const tier = infra === 'provider' ? this.host.tierOf(job) : undefined;
        const watermark = tier ? await this.host.providerBlocks.watermark(job) : null;
        await this.host.markForHuman(job.event, message, 'infrastructure');
        if (tier && watermark !== null) await this.host.providerBlocks.record(job, tier, watermark);
      }
    }
  }

  // A finished planner can have handed back an infrastructure blocker or left nothing at all. The ordinary planner uses shared infra
  // retries for the former and one delivery retry for the latter. An existing epic replan keeps its own recovery policy.
  async handlePlannerCompletion(
    job: Job,
    now: number,
    finish: (reason: 'finished' | 'error' | 'no_delivery', infra: InfraKind | null) => void,
  ): Promise<boolean> {
    const { config, forge, jobs } = this.host;
    const event = job.event;
    if (
      !config.forgeAccess ||
      !forgeTraits(config).plannerCompletion ||
      !job.started ||
      event.pull_request ||
      !this.host.isPlannerLabel(job.label)
    )
      return false;
    const repository = event.repository.full_name;
    if (isDry(config, repository) || jobs.epicGaps.has(this.host.issueKey(event))) return false;
    const number = event.issue.number;
    const key = this.host.issueKey(event);
    const previousLabels = jobs.getLabels(key);
    let infra: 'clone' | 'provider' | null = null;
    let questionLabels: string[] | null = null;
    let handBack = false;
    try {
      const issue = await forge.getIssue(repository, number);
      if (issue?.state !== 'open' || !Array.isArray(issue.labels)) return false;
      await this.refusePlannerReleaseLabels(job, issue.labels);
      const labels = issue.labels.map((entry) => entry?.name);
      if (
        !labels.includes(job.label) ||
        [config.blockedLabel, config.holdLabel, config.operatorLabel].some((label) => labels.includes(label))
      )
        return false;

      const dependencies = await forge.dependencies(repository, number);
      if (!Array.isArray(dependencies)) return false;
      if (dependencies.some((child) => child?.state !== 'closed')) {
        if (dependencies.some((child) => child?.state === 'open'))
          metrics.inc('forgehands_planner_outcomes_total', { outcome: 'split' });
        return false;
      }
      const comments = await forge.listComments(repository, number, 50, 'issue');
      if (!Array.isArray(comments) || comments.length >= 50) return false;
      // Allow clock skew when deciding silence, but never let a report from an earlier attempt spend another retry.
      const since = job.started - 60000;
      const recent = comments.filter((comment) => !(Date.parse(comment.created_at) < since));
      if (recent.length) {
        const final = finalPlannerComment(recent, await forge.agentLogin?.(), job.started, now);
        if (!final) return false;
        infra = classifyPlannerInfraComment(final);
        if (!infra) {
          if (isPlannerQuestion(final)) {
            questionLabels = labels.filter((label): label is string => typeof label === 'string');
          } else if (/^no split (?:is )?needed[.!]?$/i.test(final[0].trimEnd())) {
            handBack = true;
          } else return false;
        }
      }
    } catch (error) {
      this.host.logger.error('could not check the outcome of planner ' + job.key + ':', error.message);
      return false;
    }

    if (infra) {
      if (this.host.deliveryCheck.superseded(job)) return true;
      finish('error', infra);
      await this.settleTrial(job, 'error');
      if (await retryInfra(this.host, job, infra, now)) {
        this.auditRetry(job);
        metrics.inc('forgehands_planner_outcomes_total', { outcome: 'retry' });
      } else {
        Object.assign(job, { status: 'failed', result: 'error' });
        this.auditState(job);
        await this.host.markForHuman(
          event,
          'ForgeHands: planner infrastructure (' + infra + ') retries are used up. A human has to look at this issue.',
          'infrastructure',
        );
      }
      await jobs.persist(now);
      return true;
    }

    await this.settleTrial(job, 'finished');
    if (this.host.deliveryCheck.superseded(job)) return true;
    if (questionLabels) {
      finish('finished', null);
      job.result = 'plan_question';
      // A newer webhook snapshot (received during the reads) must win over the live read above.
      if (jobs.getLabels(key) === previousLabels) jobs.setLabels(key, questionLabels, now);
      await jobs.persist(now);
      metrics.inc('forgehands_planner_outcomes_total', { outcome: 'question' });
      return true;
    }
    if (handBack) return this.returnPlannerToWorker(job, previousLabels, now, () => finish('finished', null));
    // Silence is now confirmed. Finish the original attempt before any requeue or terminal save.
    finish('no_delivery', null);
    if (!job.delivery_retry) {
      Object.assign(job, {
        status: 'queued',
        delivery_retry: 1,
        started: undefined,
        conversation_id: undefined,
        finished: undefined,
        result: undefined,
      });
      this.auditRetry(job);
      metrics.inc('forgehands_planner_outcomes_total', { outcome: 'retry' });
      this.host.logger.error(job.key + ' finished without a sub-issue or a comment, running the planner once more');
    } else {
      Object.assign(job, { status: 'failed', result: 'no_delivery' });
      this.auditState(job);
      this.tierRunEnded(job, 'no_delivery');
      await this.host.markForHuman(
        event,
        'ForgeHands: the planner finished twice without an open sub-issue or a comment. A human has to look at this issue.',
        'plan_no_delivery',
      );
    }
    await jobs.persist(now);
    return true;
  }

  // A planner may not set a release or hotfix label, or a release route, on its ticket: only a human starts a release. A label it added
  // during its run is taken off again; one that was on the ticket when the run started is left alone.
  async refusePlannerReleaseLabels(job: Job, current: Label[]): Promise<void> {
    const { config, forge } = this.host;
    const baseline = job.event.issue.labels;
    // Without the labels the run started with, a label on the ticket cannot be told apart from an added one: refuse nothing.
    if (!Array.isArray(baseline)) return;
    const before = new Set(baseline);
    const refused = plannerRefusedLabels(config.releaseTickets ?? null, config.routes);
    const repository = job.event.repository.full_name;
    const number = job.event.issue.number;
    for (const label of current) {
      if (!refused.has(label?.name) || before.has(label.name)) continue;
      try {
        await forge.removeLabel(repository, number, label, 'issue');
        this.host.logger.error(
          job.key + ': the planner set the label ' + label.name + ', which only a human may set; it was removed',
        );
      } catch (error) {
        this.host.logger.error(job.key + ': could not remove the label ' + label.name + ':', error.message);
      }
    }
  }

  // A positive no-split report is not silence. Re-read before swapping labels so an intervening hold or manual reroute wins.
  async returnPlannerToWorker(
    job: Job,
    previousLabels: string[] | null,
    now: number,
    finish: () => void,
  ): Promise<boolean> {
    const { config, forge, jobs } = this.host;
    const event = job.event;
    const key = this.host.issueKey(event);
    const repository = event.repository.full_name;
    const number = event.issue.number;
    const busy = () => jobs.list(true).some((run) => run.key.startsWith(key + ':'));
    const target = this.host.plannerWorkerLabel(job);
    const returned = this.host.plannerReturnedToWorker(job);
    try {
      const issue = await forge.getIssue(repository, number);
      if (issue?.state !== 'open' || !Array.isArray(issue.labels)) return true;
      const labels = issue.labels.map((label) => label?.name).filter((name) => typeof name === 'string');
      const planner = issue.labels.find((label) => label?.name === job.label);
      const competingRoute = labels.some((name) => name !== job.label && config.routes.get(name)?.kind === 'issue');
      const stopped = [config.blockedLabel, config.holdLabel, config.operatorLabel].some((name) =>
        labels.includes(name),
      );
      if (!planner?.id || stopped || competingRoute || busy() || jobs.getLabels(key) !== previousLabels) return true;
      if (!target || returned) {
        await this.host.markForHuman(
          event,
          returned
            ? 'ForgeHands: the planner already returned this issue to a worker. A human has to decide the next step.'
            : 'ForgeHands: the planner found no split, but there is no unambiguous worker route. A human has to choose one.',
          'plan_no_worker',
        );
        return true;
      }
      const worker = await forge.findOrCreateLabel(repository, target, '#0e8a16');
      if (!worker?.id || busy() || jobs.getLabels(key) !== previousLabels) return true;
      // The worker trigger can immediately enqueue new work. Finish the planner attempt first.
      finish();
      // Apply the worker trigger first: a failed label write must not leave the issue without a route.
      await forge.addLabels(repository, number, [worker], 'issue');
      await forge.removeLabel(repository, number, planner, 'issue');
      const next = [...labels.filter((name) => name !== job.label), target];
      job.result = 'plan_back_to_worker';
      if (jobs.getLabels(key) === previousLabels) jobs.setLabels(key, next, now);
      await jobs.persist(now);
      await this.host.enqueue(
        {
          source: event.source,
          type: 'issues.labeled',
          repository: event.repository,
          sender: { login: null },
          label: target,
          issue: {
            ...event.issue,
            title: issue.title ?? event.issue.title,
            body: issue.body ?? event.issue.body,
            comments: issue.comments ?? event.issue.comments,
            html_url: issue.html_url ?? event.issue.html_url,
            labels: next,
          },
        },
        { wake: false },
      );
      metrics.inc('forgehands_planner_outcomes_total', { outcome: 'back_to_worker' });
    } catch (error) {
      this.host.logger.error('could not return planner ' + job.key + ' to a worker:', (error as Error).message);
    }
    return true;
  }

  // Why a paused run stays stopped, or null when it may be resumed. The operator stops a run by removing its trigger label (or closing the ticket):
  // the label of an issue route is on the issue, that of a round route on the pull request; routes that start on a CI result, a conflict or a
  // closed epic have no label to look at, so only a closed ticket stops them. One read of the forge. Without forge access nothing can be
  // read, so the run is resumed as it always was.
  async pauseStop(job: Job): Promise<string | null> {
    if (!this.host.config.forgeAccess) return null;
    const event = job.event;
    const repository = event.repository.full_name;
    const kind = this.host.config.routes.get(job.label)?.kind;
    const labelled = kind === 'issue' || kind === 'pull_request';
    if (event.pull_request) {
      const pull = await this.host.forge.getPull(repository, event.pull_request.number);
      if (pull.state === 'closed' || pull.merged) return 'the pull request is closed';
      return !labelled || (pull.labels || []).some((label) => label.name === job.label)
        ? null
        : 'the trigger label is gone';
    }
    const issue = await this.host.forge.getIssue(repository, event.issue.number);
    if (issue.state === 'closed') return 'the issue is closed';
    return !labelled || (issue.labels || []).some((label) => label.name === job.label)
      ? null
      : 'the trigger label is gone';
  }

  // Stage A (RESUME_ATTEMPTS): a run that ended stuck or timed out goes on in its own conversation, which keeps its context. One message says
  // what happened and asks for another approach, then the run is started again; the job is running again and counts the resume. A paused run
  // (an interruption, PAUSE_RESUMES) goes on the same way with a neutral message and a budget of its own. Once the budget of the state is used
  // up, or the run is not one of RESUMABLE (an iteration limit: nothing in the API raises it, so a continued run would stop at the same limit),
  // this returns false and the next stage decides. A message that could not be sent counts as not continued.
  async resume(job: Job, state: string, now: number): Promise<boolean> {
    // A decision run is not continued: a second message would let it decide twice (see ./scope-routing.ts).
    if (isScopeApprovalJob(job)) return false;
    const paused = state === 'paused';
    const used = paused ? job.pause_resumes || 0 : job.resumes || 0;
    const budget = paused ? this.host.config.pauseResumes : this.host.config.resumeAttempts;
    if (!(paused || RESUMABLE.has(state)) || !job.conversation_id || used >= budget) return false;
    const repository = job.event.repository.full_name;
    const conversation = '/api/conversations/' + encodeURIComponent(job.conversation_id);
    // A timed out run is still running in OpenHands: it is paused first, so that the message does not go to a busy agent (best effort).
    if (state === 'timeout') {
      try {
        await this.host.api('POST', conversation + '/pause', undefined, repository);
      } catch (error) {
        this.host.logger.error('could not pause ' + job.key + ' before it is continued:', error.message);
      }
    }
    // The message and the run are two calls: a run call that is not answered is repeated on its own (startResumed), never the message.
    const text = paused
      ? PAUSE_MESSAGE
      : 'The run stopped as ' +
        state +
        '. Do not repeat what you did last. Look at the current state of the branch and of the checks, take a different approach, and end with the finish tool and a short summary.';
    try {
      await this.host.sendMessage(job, text);
    } catch (error) {
      this.host.logger.error(
        job.key +
          ': ' +
          state +
          ', the message to continue it was not sent (' +
          error.message +
          '), the next stage decides',
      );
      return false;
    }
    const counted = paused ? { pause_resumes: used + 1 } : { resumes: used + 1 };
    Object.assign(job, {
      status: 'running',
      ...counted,
      resumed_from: state,
      resumed_at: now,
      resume_pending: true,
      finished: undefined,
      result: undefined,
    });
    metrics.inc('forgehands_resumes_total', {
      kind: this.host.config.routes.get(job.label)?.kind || 'issue',
      state: known(state, [...RESUMABLE, 'paused']),
    });
    this.host.logger.error(job.key + ': ' + state + ', resuming the conversation (' + (used + 1) + '/' + budget + ')');
    await this.startResumed(job);
    return true;
  }

  private observeTokens(job: Job, usage: TokenTotals): boolean {
    const observed: TokenTotals = { ...(job.tokens_observed ?? job.tokens_seen) };
    const totals: TokenTotals = { ...job.tokens };
    let changed = false;
    for (const field of TOKEN_FIELDS) {
      const value = usage[field];
      const previous = observed[field];
      if (value === undefined || (previous !== undefined && value <= previous)) continue;
      observed[field] = value;
      totals[field] = (totals[field] ?? 0) + (value - (previous ?? 0));
      changed = true;
    }
    if (changed) {
      job.tokens_observed = observed;
      job.tokens = totals;
    }
    return changed;
  }

  // Count from the observed high-water marks even if the boundary poll omits usage or fails.
  private countTokens(job: Job): boolean {
    const observed = job.tokens_observed;
    if (!observed) return false;
    const baseline: TokenTotals = { ...job.tokens_seen };
    const delta: TokenTotals = {};
    let changed = false;
    for (const field of TOKEN_FIELDS) {
      const value = observed[field];
      const previous = baseline[field];
      if (value === undefined || (previous !== undefined && value <= previous)) continue;
      baseline[field] = value;
      delta[field] = value - (previous ?? 0);
      changed = true;
    }
    if (!changed) return false;
    job.tokens_seen = baseline;
    const tiers = new Set([...this.host.config.routes.values()].map((route) => route.tier));
    const labels = {
      repository: known(String(job.event?.repository?.full_name).toLowerCase(), this.host.config.allowedRepos),
      tier: known(this.host.tierOf(job), tiers),
      kind: known(this.host.config.routes.get(job.label)?.kind || 'issue', ROUTE_KINDS),
    };
    for (const type of TOKEN_TYPES)
      if ((delta[type] ?? 0) > 0) metrics.inc('forgehands_tokens_total', { ...labels, type }, delta[type]);
    return true;
  }

  // The run call of a continued conversation. 200 starts it, 409 says it runs already: both clear the pending call. 404 means the conversation is
  // gone (the next poll says so). Any other answer, or no answer, keeps the call pending for the next poll.
  async startResumed(job: Job): Promise<void> {
    try {
      const response = await this.host.api(
        'POST',
        '/api/conversations/' + encodeURIComponent(job.conversation_id!) + '/run',
        undefined,
        job.event.repository.full_name,
      );
      if (response.ok || response.status === 409) {
        delete job.resume_pending;
        job.resumed_at = this.host.now();
      } else if (response.status === 404) {
        delete job.resume_pending;
      } else {
        this.host.logger.error(
          job.key + ': the continued run was not started (HTTP ' + response.status + '), trying again',
        );
      }
    } catch (error) {
      this.host.logger.error(job.key + ': the continued run was not started (' + error.message + '), trying again');
    }
  }

  private async roundWithoutCommit(job: Job): Promise<void> {
    Object.assign(job, { status: 'failed', result: 'no_delivery', round_without_commit: true });
    this.auditState(job);
    metrics.inc('forgehands_rounds_without_commit_total', { repository: job.event.repository.full_name });
    const comment = await this.host.deliveryCheck.roundRebuttal(job);
    if (comment !== undefined) {
      try {
        if (await this.host.enqueueSameHeadReview(job, comment)) return;
      } catch (error) {
        this.host.logger.error('could not queue same-head review for ' + job.key + ':', error.message);
      }
    }
    const { repository, pull_request: pr } = job.event;
    try {
      await this.host.forge.addComment(
        repository.full_name,
        pr!.number,
        'ForgeHands: This follow-up finished, but no commit was pushed to the pull request.',
        'pull',
      );
    } catch (error) {
      this.host.logger.error('could not comment on ' + job.key + ':', error.message);
    }
    if (!(await this.escalateFailure(job, 'no_delivery'))) await this.reportFailure(job, 'no_delivery');
  }

  // Stage B (FAILURE_ESCALATE): a round that is still stuck, timed out or out of iterations (after stage A, or at once for the iteration limit) starts
  // once more on the profile of its escalate_to route, on the same pull request and branch, with the own route's prompt and limits. It is one
  // extra try per head commit: a second failure on the same commit goes to the human, and it does not use up a MAX_ROUNDS round. The run is
  // queued like any run (the escalation is the same as the last-round escalation: the job is `escalated`). Returns true when it was queued.
  async escalateFailure(job: Job, state: string): Promise<boolean> {
    const route = routeWithin(this.host.config, job.event.repository.full_name, this.host.config.routes.get(job.label));
    if (
      !this.host.config.failureEscalate ||
      !route?.escalateTo ||
      !ROUND_KINDS.has(route.kind) ||
      !job.event.pull_request ||
      job.escalated ||
      !ESCALATABLE.has(state) ||
      !this.host.config.forgeAccess
    )
      return false;
    if (
      state === 'no_delivery' &&
      (route.kind !== 'pull_request' || !job.round_without_commit || !this.host.config.routes.has(route.escalateTo))
    )
      return false;
    const repository = job.event.repository.full_name;
    const number = job.event.pull_request.number;
    let head: string;
    try {
      const pr = await this.host.forge.getPull(repository, number);
      if (!pr || pr.state !== 'open' || pr.merged || typeof pr.head?.sha !== 'string') return false;
      head = pr.head.sha;
    } catch (error) {
      this.host.logger.error(
        'could not read the head of #' + number + ', no escalation of ' + job.key + ':',
        error.message,
      );
      return false;
    }
    if (state === 'no_delivery' && head !== job.round_start_head) return false;
    const prefix = this.host.issueKey(job.event) + ':' + job.label;
    const ordinaryKey = prefix + ':' + head.slice(0, 8);
    const escalationKey = prefix + ':escalation:' + head;
    const key = state === 'no_delivery' ? escalationKey : ordinaryKey;
    if (
      this.host.jobs
        .list()
        .some(
          (other) =>
            other.key === escalationKey ||
            (other.key === ordinaryKey && (state !== 'no_delivery' || other.failure_escalation)),
        )
    )
      return false;
    this.host.jobs.add({
      key,
      label: job.label,
      event: { ...job.event, label: job.label },
      status: 'queued',
      created: this.host.now(),
      escalated: true,
      failure_escalation: true,
      escalated_after: state,
    });
    metrics.inc('forgehands_failure_escalations_total');
    this.host.logger.error(
      job.key + ': ' + state + ', starting once more on ' + route.escalateTo + ' (head ' + head.slice(0, 8) + ')',
    );
    return true;
  }

  // A worker issue run that ended with the iteration limit gets another try before the ticket is split (see iterationStep): the first end gives
  // the next run twice its limit when the ticket's open pull request lists one of its Files; the second end runs once on the stronger route of
  // escalate_to. Returns true when a run was queued; otherwise the ticket goes on to the planner or the human as before.
  async retryAfterIterations(job: Job): Promise<boolean> {
    const event = job.event;
    const route = routeWithin(this.host.config, job.event.repository.full_name, this.host.config.routes.get(job.label));
    if (
      route?.kind !== 'issue' ||
      event.pull_request ||
      this.host.isPlannerLabel(job.label) ||
      this.host.config.epicLabels.has(job.label) ||
      isDry(this.host.config, event.repository.full_name)
    )
      return false;
    const repository = event.repository.full_name;
    const number = event.issue.number;
    const ticket = this.host.issueKey(event);
    // The ledger keeps every run: the iteration-limit ends of this ticket on this label, the one just ended included.
    const ends = this.host.jobs
      .list()
      .filter(
        (other) =>
          other.status === 'failed' &&
          other.result === 'max_iterations' &&
          !other.event.pull_request &&
          other.label === job.label &&
          this.host.issueKey(other.event) === ticket,
      ).length;
    const escalation = route.escalateTo;
    const hasEscalation = !!escalation && this.host.config.routes.has(escalation);
    if (ends > 2 || (ends === 2 && !hasEscalation)) return false;
    // A profile whose iteration limit leaves no room for the doubled run gets none: it would only run into the same limit again.
    const cap = factoryOf(this.host.config.factoryProfiles, repository)?.limits.maxIterations ?? null;
    const visibleTarget =
      ends === 1 &&
      (cap === null || iterationLimitOf(route.maxIterations, { max_iterations_extended: true }) <= cap) &&
      (await visibleExtensionTarget(this.host.forge, this.host.logger, repository, number, event.issue.body ?? ''));
    const step = iterationStep({ ends, visibleTarget, escalated: !!job.escalated, hasEscalation });
    if (!step) return false;
    const next = {
      key: ticket + ':' + job.label + ':max_iterations:' + ends,
      label: job.label,
      event: { ...event, label: job.label },
      status: 'queued' as const,
      created: this.host.now(),
    };
    if (step === 'extend') this.host.jobs.add({ ...next, max_iterations_extended: true });
    else {
      this.host.jobs.add({ ...next, escalated: true, failure_escalation: true, escalated_after: 'max_iterations' });
      metrics.inc('forgehands_failure_escalations_total');
    }
    this.host.logger.error(
      job.key +
        ': ended with max_iterations (' +
        ends +
        '), ' +
        (step === 'extend' ? 'the next run gets twice its iteration limit' : 'the next run starts on ' + escalation),
    );
    const text =
      step === 'extend'
        ? 'ForgeHands: the run for ' +
          job.label +
          ' ended with "max_iterations". The open pull request lists one of the Files of this ticket, so the next run gets twice its iteration limit, once.'
        : 'ForgeHands: the run for ' +
          job.label +
          ' ended with "max_iterations" again. The next run goes on the stronger route ' +
          escalation +
          ', once.';
    try {
      await this.host.forge.addComment(repository, number, text, 'issue');
    } catch (error) {
      this.host.logger.error('could not comment the iteration retry of ' + job.key + ':', error.message);
    }
    return true;
  }

  // A run that ran out of time (a continuation that never started counts the same): it is either escalated (stage B) or reported (stage C, as before).
  async failed(job: Job, state: string, now: number, usage: AttemptUsage | null = null): Promise<boolean> {
    const conversationId = job.conversation_id;
    Object.assign(job, { status: 'failed', result: state, finished: now });
    this.auditState(job);
    await this.runEnded(job, state, now);
    // A failed run that was actually a clone failure is queued again instead of escalated or reported (see clone-handback.ts).
    if (await this.host.deliveryCheck.cloneHandback(job)) {
      this.finishAttempt(job, state, now, usage, 'clone', conversationId);
      return true;
    }
    this.finishAttempt(job, state, now, usage, null, conversationId);
    await this.settleTrial(job, state);
    if (!(await this.escalateFailure(job, state))) await this.reportFailure(job, state);
    return true;
  }

  // The end of the run of the half-open trial settles the clone breaker; settleCloneTrial ignores every other conversation. A confirmed clone
  // handback has reopened the breaker before this point (cloneHandback), so it is never settled a second time as inconclusive.
  async settleTrial(job: Job, state: string): Promise<void> {
    const conversation = job.conversation_id;
    if (!conversation || !this.host.deliveryCheck.runsTrial(conversation)) return;
    try {
      await this.host.settleCloneTrial(
        conversation,
        state === 'finished' ? await this.host.deliveryCheck.trialOutcome(job) : 'failed',
      );
    } catch (error) {
      this.host.logger.error('could not settle the clone trial of ' + job.key + ':', error.message);
    }
  }

  // What the human is told about an issue run that delivered nothing. It names the escalation when one happened (the same route's escalate_to, read
  // from job.label: a run on the fallback route of its tier is still escalated by that route), so the notice does not claim that nothing was tried.
  deliveryNotice(job: Job): string {
    const run = 'the run for ' + job.label;
    const target = this.host.config.routes.get(job.label)?.escalateTo;
    if (job.escalated && target && job.escalated_after === 'no_delivery')
      return (
        run +
        ' finished twice without a pull request and without a comment, and once more after ' +
        target +
        ', so nothing was delivered'
      );
    if (job.escalated && target && job.escalated_after === 'handback')
      return (
        run +
        ' was handed back by a comment, and the run after it on ' +
        target +
        ' finished without a pull request and without a comment, so nothing was delivered'
      );
    return run + ' finished twice without a pull request and without a comment, so nothing was delivered';
  }

  // A run that failed for good must not vanish into the ledger. A worker run on an issue that ran out of iterations or time (max_iterations,
  // stuck, timeout) means a ticket that is too big: with SPLIT_LABEL the planner is asked to split it. A paused run is an interruption and is
  // never split. Everything else is handed to the human, on the pull request (label and mention) or, without one, as a comment on the issue.
  // Best effort: a failing call is only logged.
  async reportFailure(job: Job, state: string): Promise<void> {
    const event = job.event;
    if (!this.host.config.forgeAccess || !event || state === 'deleted' || state === 'finished') return;
    // A scope approval that ends badly is not split or handed over: the request stays for the next pass to read (see ./scope-routing.ts).
    if (isScopeApprovalJob(job)) {
      this.host.logger.error(job.key + ': the scope approval ended as ' + state + ', no planner outcome or hand-over');
      return;
    }
    const kind = this.host.config.routes.get(job.label)?.kind;
    const what =
      job.round_without_commit && state === 'no_delivery'
        ? 'the follow-up for ' + job.label + ' pushed no commit. A human needs to take over.'
        : state === 'no_delivery'
          ? this.deliveryNotice(job)
          : 'the run for ' +
            job.label +
            (event.pull_request ? ' on pull request #' + event.pull_request.number : '') +
            ' ended with "' +
            state +
            '"';
    try {
      if (state === 'max_iterations' && (await this.retryAfterIterations(job))) return;
      const exhausted = state === 'max_iterations' || state === 'stuck' || state === 'timeout';
      const { splitLabel, blockedLabel, holdLabel, operatorLabel } = this.host.config;
      if (
        splitLabel &&
        this.host.isPlannerLabel(splitLabel) &&
        kind === 'issue' &&
        !event.pull_request &&
        exhausted &&
        job.label !== splitLabel &&
        !this.host.plannerReturnedToWorker(job) &&
        !this.host.config.epicLabels.has(job.label)
      ) {
        const number = event.issue.number;
        const repository = event.repository.full_name;
        if (isDry(this.host.config, repository)) return;
        const issue = await this.host.forge.getIssue(repository, number);
        if (issue?.state !== 'open' || !Array.isArray(issue.labels)) return;
        const failed = issue.labels.find((entry) => entry?.name === job.label);
        const names = issue.labels.map((entry) => entry?.name).filter((name) => typeof name === 'string');
        if (!failed || [blockedLabel, holdLabel, operatorLabel, splitLabel].some((name) => names.includes(name)))
          return;
        const limit = this.host.config.splitDepth;
        if (
          limit > 0 &&
          (await exhaustionSplitDepth(
            this.host.forge,
            this.host.jobs,
            repository,
            number,
            issue.body ?? event.issue.body,
            limit,
            this.host.logger,
          )) >= limit
        ) {
          metrics.inc('forgehands_split_refused_total');
          await this.host.markForHuman(
            event,
            'ForgeHands: ' +
              what +
              ', and this ticket is already a slice of a split ticket (SPLIT_DEPTH=' +
              limit +
              '). A human has to decide: make it smaller by hand, raise the limits, or drop it.',
            'failed_run',
            { why: state },
          );
          return;
        }
        const split = await this.host.forge.findOrCreateLabel(repository, splitLabel, '#5319e7');
        await this.host.forge.addComment(
          repository,
          number,
          'ForgeHands: ' +
            what +
            ', so the ticket is probably too big for one run. It goes to the planner (' +
            splitLabel +
            ') to be split into slices.',
          'issue',
        );
        await this.host.forge.removeLabel(repository, number, failed, 'issue');
        await this.host.forge.addLabels(repository, number, [split], 'issue');
        this.host.jobs.recordExhaustionSplit(repository, number);
        const ticket = this.host.issueKey(event);
        const labels = [...names.filter((name) => name !== job.label), splitLabel];
        this.host.noteTicket(ticket, { split_at: this.host.now() });
        // The label was applied by us: do not depend on a webhook (which may be disabled or reject our account).
        await this.host.enqueue(
          {
            source: event.source,
            type: 'issues.labeled',
            repository: event.repository,
            sender: { login: null },
            label: splitLabel,
            issue: {
              ...event.issue,
              title: issue.title ?? event.issue.title,
              body: issue.body ?? event.issue.body,
              comments: issue.comments ?? event.issue.comments,
              html_url: issue.html_url ?? event.issue.html_url,
              labels,
            },
          },
          { wake: false },
        );
        // A later webhook for the same label change should not restart a completed planner either.
        this.host.jobs.setLabels(ticket, labels, this.host.now());
        return;
      }
      const text = what + '. A human has to look at it.';
      if (event.pull_request) await this.host.markForHuman(event, 'ForgeHands: ' + text, 'failed_run', { why: state });
      else {
        this.host.tell('failed', event, { why: state });
        await this.host.forge.addComment(
          event.repository.full_name,
          event.issue.number,
          mentionOf(this.host.config) + 'ForgeHands: ' + text,
          'issue',
        );
      }
    } catch (error) {
      this.host.logger.error('could not report the failure of ' + job.key + ':', error.message);
    }
  }
}
