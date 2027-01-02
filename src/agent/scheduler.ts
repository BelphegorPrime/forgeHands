import type { TraceSpan, Tracing } from '../trace.ts';
// Which queued job starts next, and starting it: the order of the queue, the limits per tier, repository and hour, quota and disk holds,
// and the start of a conversation.

import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { isDry } from '../dry.ts';
import { forgeTraits } from '../forge/traits.ts';
import { metrics } from '../metrics.ts';
import {
  hotfixPullMatches,
  hotfixWorkerEvent,
  hotfixWorkerRule,
  readHotfixWorker,
  storedHotfixForPull,
} from '../release/hotfix/worker.ts';
import { factoryOf } from '../runtime/config/factory-profiles.ts';
import { advanceLegacyRelease } from '../release/legacy-scheduler.ts';
import type { AuditEvent, AuditInput, AuditScope, AuditSnapshot } from '../store/audit.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { Forge } from '../types/forge.ts';
import type {
  AttemptRecord,
  DirectConfig,
  Fetch,
  ForgeEvent,
  Job,
  Json,
  Logger,
  NormalizedEvent,
  ProviderWait,
  Route,
  RouteKind,
} from '../types.ts';
import { prKey, ticketKey } from '../utils/keys.ts';
import { isExactSha } from '../utils/redact.ts';
import { prAuditCorrelation, ticketAuditCorrelation } from './audit-context.ts';
import { issueOfBranch, REVERT_BRANCH } from './bot.ts';
import { checkFacts } from './checks.ts';
import type { CloneBreaker } from './clone-breaker.ts';
import { controlBlocks } from './control.ts';
import { activeLimitOverride, activeRuntimeLimits, type LimitOverrides } from './control-limits.ts';
import type { DeliveryCheck } from './delivery.ts';
import { verifyReviewerIdentity } from './epic-reviewer-identity.ts';
import { credentialRoleOf, enrolledStartSecrets, managedReviewerSecrets } from './epic-reviewer-start.ts';
import { factoryPin, routeWithin, tierAllowed } from './factory-routes.ts';
import { handbackLine } from './handback.ts';
import { clipProviderRetryWait } from './infra-failure.ts';
import { logicalFactoryHold, logicalFactoryOf, pinLogicalFactory } from './logical-factories.ts';
import type { Merger } from './merge.ts';
import type { Nudger } from './nudge.ts';
import { iterationLimitOf, type TicketPreflight } from './preflight.ts';
import { effectivePriority, inheritedPriorities } from './priority.ts';
import { readDiscussion, readsDiscussion } from './discussion.ts';
import { isManagedEpic } from './epic-managed-prompt.ts';
import { buildPrompt, type LaterReviewContext, type PromptHistory, readPromptHistory } from './prompt.ts';
import type { ProviderBreaker } from './provider-breaker.ts';
import { isHeldRelease } from './release-admission.ts';
import {
  acquireRepositoryGrant,
  type RepositoryGrant,
  type RepositoryGrantBroker,
  type RepositoryGrantBrokers,
  revokeRepositoryGrant,
} from './repository-grant.ts';
import type { RevertKeeper } from './revert-keeper.ts';
import { stallLine } from './review-sweep.ts';
import type { RunHistory } from './run-history.ts';
import { parentHistoryContext } from './run-history-parent.ts';
import { MAX_ATTEMPTS, RECENT_STARTS, RETRY_BASE_MS, ROUND_KINDS } from './run-states.ts';
import type { SecurityReview } from './security-review.ts';
import { HELD_CHECK_MS, holdingLabel, LABELS_UNREADABLE } from './ticket-hold.ts';
import type { WaitKeeper } from './wait-keeper.ts';
import type { Workspace } from './workspace.ts';

// The audit store takes only a canonical UUID for an attemptId, so the stable job identity and attempt ordinal are hashed into a
// version-4 shape. `job.id` is random per store, so it cannot be the input: a restart must reproduce the same evidence.
function auditAttemptId(job: Pick<Job, 'key' | 'created'>, ordinal: number, policyDeferrals = 0): string {
  const hex = createHash('sha256')
    .update(job.key + '@' + job.created + '-a' + ordinal + (policyDeferrals ? '-d' + policyDeferrals : ''), 'utf8')
    .digest('hex');
  return shapeUuid(hex);
}

function shapeUuid(hex: string): string {
  return (
    hex.slice(0, 8) +
    '-' +
    hex.slice(8, 12) +
    '-4' +
    hex.slice(13, 16) +
    '-8' +
    hex.slice(17, 20) +
    '-' +
    hex.slice(20, 32)
  );
}

// The attempt id of another transition of a job (a hold, a release, a retry or a terminal state), shaped like auditAttemptId. The tag
// carries the ordinal, so each transition has its own identity and a repeat of the same one is refused by the store.
export function auditTransitionId(job: Pick<Job, 'key' | 'created'>, tag: string): string {
  return shapeUuid(
    createHash('sha256')
      .update(job.key + '@' + job.created + '-' + tag, 'utf8')
      .digest('hex'),
  );
}

// The repository, scope and correlation of a job's audit events: its pull request, or else its ticket. Undefined without a usable number.
export function auditSubject(job: Job):
  | {
      repository: string;
      scope: AuditScope;
      correlationId: string;
      issue?: number;
      pullRequest?: number;
    }
  | undefined {
  const repository = (job.event.repository?.full_name ?? '').toLowerCase();
  if (!repository) return undefined;
  const pullRequest = job.event.pull_request?.number;
  if (typeof pullRequest === 'number' && Number.isSafeInteger(pullRequest) && pullRequest > 0)
    return {
      repository,
      scope: { kind: 'pull_request', repository, pullRequest },
      correlationId: prAuditCorrelation(repository, pullRequest),
      pullRequest,
    };
  const issue = job.event.issue?.number;
  if (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue <= 0) return undefined;
  return {
    repository,
    scope: { kind: 'ticket', repository, issue },
    correlationId: ticketAuditCorrelation(repository, issue),
    issue,
  };
}

// The eventId of the job's latest dispatch event (the intent or the outcome of its last start) in the committed audit, if there is one.
// Starts with a policy deferral take other attempt ids and are not found here.
export function latestDispatchEventId(jobs: { auditSnapshot(): AuditSnapshot }, job: Job): string | undefined {
  const starts = new Set<string>();
  for (let ordinal = 1; ordinal <= (job.attempts ?? 0) + 1; ordinal += 1) starts.add(auditAttemptId(job, ordinal));
  let latest: AuditEvent | undefined;
  for (const event of jobs.auditSnapshot().events) {
    if (
      event.type === 'dispatch' &&
      event.source === 'openhands' &&
      event.attemptId !== undefined &&
      starts.has(event.attemptId) &&
      (!latest || event.sequence > latest.sequence)
    )
      latest = event;
  }
  return latest?.eventId;
}

/** The audit store takes a bounded token, never a free-form route label (the same mapping as the dispatcher's route events). */
function auditRouteToken(label: string): string {
  const token = label
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 32);
  return /^[a-z]/.test(token) ? token : 'route';
}

// What Scheduler reaches on the dispatcher, and nothing else: the dispatcher satisfies it structurally. Read through the host on every call,
// so that a test that swaps the config or a fake keeps working.
export interface SchedulerHost {
  /** The application's HTTP client: the legacy release preparation and the reviewer identity of a managed epic go through it. */
  send: Fetch;
  config: DirectConfig;
  jobs: JobLedger;
  forge: Forge;
  logger: Logger;
  now: () => number;
  // The collaborators of a start, each with only the calls this module makes.
  cloneBreaker: Pick<CloneBreaker, 'holds' | 'trialReady' | 'wouldBlock'>;
  providerBreaker: Pick<ProviderBreaker, 'abandon' | 'canStart' | 'claim' | 'confirm' | 'snapshot'>;
  workspace: Pick<Workspace, 'holding'>;
  merger: Pick<Merger, 'ciGreen' | 'clearApproval'>;
  deliveryCheck: Pick<DeliveryCheck, 'readRoundHead' | 'roundFinding'>;
  nudger: Pick<Nudger, 'nudgeChecks'>;
  preflight: Pick<TicketPreflight, 'notesOf'>;
  revertKeeper: Pick<RevertKeeper, 'reviewSource'>;
  securityReview: Pick<SecurityReview, 'startSecurityReview'>;
  reportDocumentationDrift(event: ForgeEvent, pins?: Job['checks']): Promise<void>;
  waitKeeper: Pick<WaitKeeper, 'filesBlockers'>;
  runHistory: Pick<RunHistory, 'publish'>;
  tracing: Tracing;
  takeJobOrigin(job: Job): { context: TraceSpan['context']; enqueuedAt: number } | undefined;
  api(
    method: string,
    path: string,
    body?: unknown,
    repository?: string,
    timeoutMs?: number,
    traceparent?: string,
  ): Promise<Response>;
  abandonCloneTrial(owner: string): Promise<boolean>;
  admitCloneTrial(owner: string): Promise<boolean>;
  confirmCloneTrial(owner: string, conversation: string): Promise<boolean>;
  commitGreen(event: ForgeEvent): Promise<boolean>;
  commitRecovered(event: ForgeEvent): Promise<boolean>;
  effectiveRoute(job: Job, now: number): { route: Route; fellBack?: string; providerFallback?: boolean };
  escalationTarget(job: Job): Route | undefined;
  forgeLoginForToken(
    token: string | undefined,
    options?: { fresh?: boolean; logFailure?: boolean },
  ): Promise<string | undefined>;
  holdsCiOutcome(job: Job, event: ForgeEvent): boolean;
  isPlannerLabel(label: string): boolean;
  isStale(event: ForgeEvent): Promise<boolean>;
  endPullOfClosedTicket(event: ForgeEvent): Promise<void>;
  limitFor(event: ForgeEvent, kind: RouteKind | undefined): number;
  openDependencies(event: NormalizedEvent, number: number): Promise<number[] & { local?: number[] }>;
  roundsUsedUp(event: ForgeEvent, limitName?: 'CONFLICT_ROUNDS' | 'MAX_ROUNDS', onMarked?: () => void): Promise<void>;
  route(label: string): Route;
  sameHeadReviewEligible(event: ForgeEvent): Promise<boolean>;
  secretValues(): string[];
  tierOf(job: Job): string | undefined;
  usedFor(event: ForgeEvent, kind: RouteKind | undefined): number;
}

// ForgeHands runs one forge instance today, so its grant brokers are keyed by this name until a repository is routed to an instance (epic #1412).
const REPOSITORY_GRANT_INSTANCE = 'default';

function enrolledBinding(
  config: DirectConfig,
  repository: string,
): { ok: true; url: string } | { ok: false; reason: string } {
  const routing = config.repositoryInstanceRouting;
  const binding = routing?.bindings.get(repository);
  if (binding === undefined) return { ok: false, reason: 'repository instance binding is missing' };
  if (binding === null) return { ok: false, reason: 'repository instance binding is ambiguous' };
  const instance = routing?.instances.get(binding);
  if (!instance) return { ok: false, reason: 'repository instance binding is unknown' };
  if (binding !== 'default') return { ok: false, reason: 'repository instance binding is not default' };
  if (!config.forgeAccess || instance.url !== config.forgeAccess.url || instance.kind !== config.forge)
    return { ok: false, reason: 'default repository instance does not match the active forge' };
  return { ok: true, url: instance.url };
}

export class Scheduler {
  host: SchedulerHost;
  // The brokers of the trusted forge instances, read at each start; an empty map refuses every broker-required role.
  private readonly grantBrokers: RepositoryGrantBrokers;
  cooldowns = new Map<string, number>(); // tier -> until when its model is out of quota (not kept across a restart: the next error sets it again)
  // The control transitions (holds and releases) recorded per job id, see noteControlGate.
  controlTransitions = new Map<string, number>();
  providerHolds = new Map<string, ProviderWait>(); // tier -> continuous provider-outage interval (epoch ms); tracked apart from the shared quota cooldowns so a quota expiry never extends it

  private laterReviewContext(event: Job['event']): LaterReviewContext | undefined {
    if (event.type !== 'ci.success' || !event.pull_request || event.bot || event.same_head_review) return;
    const jobs = this.host.jobs;
    const previous = jobs.reviewRounds.get(prKey(event.repository.full_name, event.pull_request.number))?.previous;
    const current = event.ci?.commit_sha;
    const firstHead = previous?.firstHead ?? previous?.head;
    const objectId = (id: string | undefined): id is string =>
      typeof id === 'string' && (id.length === 40 || id.length === 64) && !/[^0-9a-f]/i.test(id);
    if (!previous || !objectId(previous.head) || !objectId(current) || !objectId(firstHead)) return;
    if (previous.head.toLowerCase() === current.toLowerCase()) return;
    const blockingFindings =
      previous.blockingFindings ??
      previous.keys.flatMap((key) => {
        try {
          const pair: unknown = JSON.parse(key);
          if (Array.isArray(pair) && pair.length === 2) {
            const [file, title] = pair;
            if (typeof file === 'string' && file.trim() && typeof title === 'string' && title.trim()) {
              return [`Blocking finding: ${file} | ${title}`];
            }
          }
        } catch {
          // A corrupt legacy key must not hide the rest of the accepted findings.
        }
        return [];
      });
    return { previousHead: previous.head, firstHead, blockingFindings };
  }

  // A failed read is logged and returns undefined; the caller refuses the run, since a default-branch prompt would be the wrong base.
  private async pullBaseOf(event: Job['event']): Promise<string | undefined> {
    const pr = event.pull_request;
    if (!pr || !this.host.config.forgeAccess) return undefined;
    try {
      const pull = await this.host.forge.getPull(event.repository.full_name, pr.number);
      return pull?.base?.ref || undefined;
    } catch (error) {
      this.host.logger.error('could not read the base of #' + pr.number + ':', error.message);
      return undefined;
    }
  }

  private revertContext(event: Job['event']) {
    const ref = event.pull_request?.head_ref;
    if (!ref || !REVERT_BRANCH.test(ref)) return null;
    const number = Number(ref.slice('ai/revert-'.length));
    const record =
      Number.isSafeInteger(number) && number > 0
        ? this.host.revertKeeper.reviewSource(event.repository.full_name, number)
        : undefined;
    const sha = record?.sha;
    return {
      number,
      sha: typeof sha === 'string' && (sha.length === 40 || sha.length === 64) && !/[^0-9a-f]/i.test(sha) ? sha : null,
    };
  }

  constructor(host: SchedulerHost, grantBrokers: RepositoryGrantBrokers = new Map()) {
    this.host = host;
    this.grantBrokers = grantBrokers;
  }

  /**
   * Best effort like `safeAudit`: a throw or a refused input never changes whether a run starts or retries. It returns the
   * stored event because an outcome has to name its intent through `causationId`, which `safeAudit`'s boolean cannot supply.
   */
  private recordDispatchAudit(input: AuditInput): AuditEvent | undefined {
    try {
      return this.host.jobs.recordAudit(input) ?? undefined;
    } catch {
      try {
        this.host.logger.error('audit record failed');
      } catch {
        // Logging is best effort; it must not turn the swallowed failure into a throw.
      }
      return undefined;
    }
  }

  // The control hold of a job, recorded once per transition: a `hold` when a pause or drain starts to keep it queued, and a `release` the
  // first time it passes the gate again. Each transition takes the next ordinal, so an odd count means the job is held right now.
  // Repeated ticks while it is held add nothing, and a failed write is retried on the next pass.
  private noteControlGate(job: Job, blocked: boolean, now: number): void {
    try {
      if (job.status !== 'queued') return;
      const count = this.controlTransitionCount(job);
      if (blocked === (count % 2 === 1)) return;
      const subject = auditSubject(job);
      if (!subject) return;
      const attemptId = auditTransitionId(job, 'h' + (count + 1));
      const release = !blocked;
      const target =
        subject.pullRequest !== undefined ? { pullRequest: subject.pullRequest } : { issue: subject.issue };
      const recorded = this.recordDispatchAudit({
        sourceKey: { producer: 'forgehands', repository: subject.repository, attemptId, ...target },
        correlationId: subject.correlationId,
        repository: subject.repository,
        ...target,
        attemptId,
        route: auditRouteToken(job.label),
        scope: subject.scope,
        actor: 'system',
        source: 'forgehands',
        type: 'hold',
        outcome: release ? 'accepted' : 'observed',
        reasonCode: release ? 'reconciled' : 'policy',
        occurredAt: now,
      });
      if (recorded) this.controlTransitions.set(job.id, count + 1);
    } catch {
      // Best effort like recordDispatchAudit: a failed read or write never changes whether the job starts.
      this.host.logger.error('audit record failed');
    }
  }

  // The transitions of a job already in the committed audit, read once per job and kept after that. The count stops at the first
  // missing ordinal, so a pruned or never written transition ends the count there.
  private controlTransitionCount(job: Job): number {
    const known = this.controlTransitions.get(job.id);
    if (known !== undefined) return known;
    const seen = new Set(
      this.host.jobs
        .auditSnapshot()
        .events.filter((event) => event.type === 'hold' && event.source === 'forgehands')
        .map((event) => event.attemptId),
    );
    let count = 0;
    while (seen.has(auditTransitionId(job, 'h' + (count + 1)))) count += 1;
    this.controlTransitions.set(job.id, count);
    return count;
  }

  // The scope, correlation, route token and attempt id of one external start, in the closed codes the audit store accepts.
  private dispatchAuditInput(
    job: Job,
    route: string,
    attemptId: string,
    revision: string | undefined,
    outcome: 'intent' | 'accepted' | 'rejected',
    reasonCode: 'requested' | 'accepted' | 'failed' | 'policy',
    causationId?: string,
  ): AuditInput | undefined {
    const subject = auditSubject(job);
    if (!subject) return undefined;
    const { repository, scope, correlationId } = subject;
    return {
      sourceKey: { producer: 'openhands', repository, attemptId },
      correlationId,
      repository,
      ...(subject.pullRequest !== undefined ? { pullRequest: subject.pullRequest } : { issue: subject.issue }),
      attemptId,
      route,
      ...(revision !== undefined ? { revision } : {}),
      scope,
      actor: 'system',
      source: 'openhands',
      type: 'dispatch',
      outcome,
      reasonCode,
      occurredAt: this.host.now(),
      ...(causationId !== undefined ? { causationId } : {}),
    };
  }

  // The outcome of a confirmed or refused start, linked to its intent. An unknown outcome is left unpaired on purpose.
  private recordDispatchOutcome(
    job: Job,
    route: string,
    attemptId: string,
    revision: string | undefined,
    intent: AuditEvent,
    outcome: 'accepted' | 'rejected',
    reason: 'failed' | 'policy' = 'failed',
  ): void {
    const input = this.dispatchAuditInput(
      job,
      route,
      attemptId,
      revision,
      outcome,
      outcome === 'accepted' ? 'accepted' : reason,
      intent.eventId,
    );
    if (input) this.recordDispatchAudit(input);
  }

  // Record a provider-caused interval for a tier. Overlapping/touching intervals merge, preserving the start of the
  // continuous outage; an interval that begins after the previous one ended starts a fresh outage (never welded to the expired one).
  recordProviderHold(tier: string, from: number, until: number): void {
    if (!(until > from)) return;
    const existing = this.providerHolds.get(tier);
    if (existing && from <= existing.until && until >= existing.from) {
      this.providerHolds.set(tier, { from: Math.min(existing.from, from), until: Math.max(existing.until, until) });
    } else if (!existing || from > existing.until) {
      this.providerHolds.set(tier, { from, until });
    }
    // Otherwise the new interval lies entirely before the recorded one: keep the recorded (later) continuous outage.
  }

  // Whether a provider interval for `tier` is active at `now` (used by the dispatcher's effectiveRoute).
  providerHoldActive(tier: string, now: number): boolean {
    const interval = this.providerHolds.get(tier);
    return !!interval && interval.from <= now && now < interval.until;
  }

  // The provider-caused part of the hold that currently applies to a queued job, or undefined. Read-only: a fresh
  // object is returned and neither the job, the cooldowns nor the recorded intervals are mutated. Requires the job to
  // be queued, no active `next_try` blocking its selection, and `holdOf` selecting a quota hold for a tier with an
  // unexpired provider interval (so an available fallback, a higher-priority blocker, an expired hold or a quota-only
  // hold gives no current window). The start is clipped to the job's queue eligibility (creation and any applicable
  // retry eligibility); the end is the provider interval's own expiry, never the (possibly longer) quota expiry.
  providerHoldOf(job: Job, now: number): ProviderWait | undefined {
    if (job.status !== 'queued') return undefined;
    if (job.next_try && job.next_try > now) return undefined;
    const hold = this.holdOf(job, now);
    if (!hold || hold.reason !== 'quota' || !hold.tier) return undefined;
    const breaker = this.host.providerBreaker.snapshot(hold.tier);
    const deadline = breaker.state === 'open' ? breaker.retry_at : breaker.trial_until;
    const interval =
      breaker.since !== null && deadline !== null
        ? { from: breaker.since, until: deadline }
        : this.providerHolds.get(hold.tier);
    if (!interval || interval.until <= now || interval.from >= interval.until) return undefined;
    const eligible = Math.max(job.created || 0, job.next_try || 0, job.retry_at || 0);
    if (eligible > now) return undefined;
    const from = Math.max(interval.from, eligible);
    if (from >= interval.until) return undefined;
    return { from, until: interval.until };
  }

  // The attempt record of a started conversation: the route actually used, its profile and tier, and the retries the job already spent.
  // Optional chaining throughout, so a missing field refuses the record in the store instead of throwing into the start.
  private attemptOf(
    job: Job,
    route: Route,
    effective: Route,
    fellBack: string | undefined,
    target: Route | undefined,
    conversationId: string,
    now: number,
  ): AttemptRecord {
    return {
      schemaVersion: 1,
      jobKey: job.key ?? '',
      conversationId: conversationId ?? '',
      repository: job.event?.repository?.full_name ?? '',
      issue: job.event?.issue?.number ?? null,
      pullRequest: job.event?.pull_request?.number ?? null,
      route: fellBack ?? (target && route.escalateTo ? route.escalateTo : (job.label ?? '')),
      profile: effective?.profile ?? '',
      tier: effective?.tier ?? '',
      workflowKind: route?.kind ?? '',
      workflowStage: job.failure_escalation ? 'failure_escalation' : job.escalated ? 'escalated' : 'ordinary',
      round: this.host.usedFor(job.event, route?.kind) ?? 0,
      retry: (job.error_retry ?? 0) + (job.infra_retry ?? 0) + (job.rate_limited ?? 0),
      queuedAt: Number.isFinite(job.created) ? job.created : null,
      startedAt: now,
      finishedAt: null,
      terminalReason: null,
      infrastructureKind: null,
      requestedModel: null,
      actualModel: null,
      actualProvider: null,
      tokens: null,
      costAmount: null,
      costCurrency: null,
      reviewVerdict: null,
    };
  }

  // When a job that hit a quota hold may start again: the earliest end of the holds of the routes it can run on (its own or escalated route
  // and that route's fallback), or undefined when one of them is free now (a fallback takes over at once).
  earliestStart(job: Job, now: number): number | undefined {
    const base = routeWithin(
      this.host.config,
      job.event.repository.full_name,
      this.host.escalationTarget(job) ?? this.host.route(job.label),
    );
    const tiers = [
      base.tier,
      ...(base.fallbackTo && this.host.config.routes.get(base.fallbackTo)
        ? [this.host.config.routes.get(base.fallbackTo)!.tier]
        : []),
    ];
    const earliest = Math.min(
      ...tiers.map((tier) => {
        const breaker = this.host.providerBreaker.snapshot(tier);
        const providerUntil = breaker.state === 'open' ? breaker.retry_at : breaker.trial_until;
        return Math.max(this.cooldowns.get(tier) || 0, providerUntil ?? 0);
      }),
    );
    return earliest > now ? earliest : undefined;
  }

  // A CI outcome kept while an agent worked on the issue. Once no run of the issue is active any more it is judged as if it had just
  // arrived: gone when its commit is no longer the head or the status is not green (a later event can come again), otherwise started.
  async releaseDeferred(job: Job, now: number): Promise<boolean> {
    const base = job.key.split(':')[0] + ':';
    if (
      this.host.jobs
        .list(true)
        .some(
          (other) => other.id !== job.id && other.key.startsWith(base) && this.host.holdsCiOutcome(other, job.event),
        )
    ) {
      if (job.created + this.host.config.maxRunMs < now) {
        this.host.jobs.remove(job.id);
        return true;
      }
      return false;
    }
    const event = job.event;
    const kind = this.host.config.routes.get(job.label)?.kind;
    let start = !(await this.host.isStale(event));
    if (start && (kind === 'ci_success' || kind === 'sensitive_review')) start = await this.host.commitGreen(event);
    if (start && kind === 'ci_failure') start = !(await this.host.commitRecovered(event));
    if (start && ROUND_KINDS.has(kind) && this.host.usedFor(event, kind) >= this.host.limitFor(event, kind)) {
      await this.host.roundsUsedUp(event, kind === 'conflict' ? 'CONFLICT_ROUNDS' : 'MAX_ROUNDS');
      start = false;
    }
    if (!start) {
      // A CI event whose ticket is closed also closes its pull request (CLOSE_PULL_ON_CLOSED_TICKET); other drops change nothing here.
      if (kind === 'ci_success' || kind === 'ci_failure' || kind === 'sensitive_review')
        await this.host.endPullOfClosedTicket(event);
      this.host.jobs.remove(job.id);
      return true;
    }
    delete job.waiting_for_run;
    job.status = 'queued';
    await this.host.merger.clearApproval(event);
    if (kind === 'ci_success') {
      await this.host.securityReview.startSecurityReview(event);
      await this.host.reportDocumentationDrift(event, job.checks);
    }
    return true;
  }

  // The hold on a tier lives in memory and is gone after a restart; the wait of a job that was queued again for a rate limit lives in the
  // ledger. A restart clears both, so that it means "try again now" (the quota may be back, or the model was changed). If the model is still
  // out of quota the first attempt fails again and sets the hold anew (a counter keeps that from going on for ever).
  clearQuotaHolds(now: number = this.host.now()): number {
    let cleared = 0;
    for (const job of this.host.jobs.list('queued')) {
      if (job.retry_at) {
        // The scheduled provider wait ends at the clear, not at its old retry time; the capped evidence stays on the job.
        clipProviderRetryWait(job, now);
        delete job.next_try;
        delete job.retry_at;
        cleared += 1;
      }
    }
    return cleared;
  }

  // Which queued job gets the next free slot. Between repositories the starts are shared by weight (REPO_WEIGHTS, default 1; a higher weight
  // means more of the starts): the repository with the fewest recent starts per unit of weight goes first, so weights 2, 1 and 5 give 2 of 8,
  // 1 of 8 and 5 of 8 starts when all three have work. Within a repository see `before`: begun tickets first, then the oldest ticket (lowest
  // issue number) that can start now, not the one that was queued first. A repository without a startable job does not take a share: the others use it.
  // The priorities that waiting tickets lend to their open dependencies (PRIORITY_INHERIT, see inheritedPriorities) are read once per pass.
  pickNext(now: number, tried: Set<string>): Job | null {
    const heads = new Map<string, Job>();
    const candidates = new Map<string, Job[]>();
    for (const job of this.host.jobs.list('queued')) {
      if (tried.has(job.id) || (job.next_try && job.next_try > now) || !this.hasRoom(job, now)) continue;
      const repo = job.event.repository.full_name.toLowerCase();
      const list = candidates.get(repo) ?? [];
      list.push(job);
      candidates.set(repo, list);
    }
    if (!candidates.size) return null;
    const inherited = inheritedPriorities(this.host, now);
    // Pick only the head in each repository. Sorting every candidate list here repeats work for each dispatched job.
    for (const [repo, list] of candidates) {
      let head: Job | undefined;
      for (const job of list) {
        if (!head || this.before(job, head, now, inherited)) head = job;
      }
      if (head) heads.set(repo, head);
    }
    const recent = new Map<string, number>();
    for (const job of this.host.jobs
      .list()
      .filter((entry) => entry.started)
      .sort((a, b) => (b.started || 0) - (a.started || 0))
      .slice(0, RECENT_STARTS)) {
      const repo = job.event.repository.full_name.toLowerCase();
      recent.set(repo, (recent.get(repo) || 0) + 1);
    }
    let pick: { repo: string; job: Job; score: number; weight: number } | null = null;
    for (const [repo, job] of heads) {
      const weight = this.host.config.repoWeights.get(repo) ?? 1;
      const score = (recent.get(repo) || 0) / weight;
      if (
        !pick ||
        score < pick.score ||
        (score === pick.score && (weight > pick.weight || (weight === pick.weight && repo < pick.repo)))
      )
        pick = { repo, job, score, weight };
    }
    return pick!.job;
  }

  // The queue view sorts by the same comparison that pickNext uses to pick a single head.
  orderQueued(jobs: Job[], now: number, inherited = inheritedPriorities(this.host, now, false)): Job[] {
    return this.sortQueued(jobs, now, inherited);
  }

  // Copy `jobs` sorted with `before` against the given inheritance snapshot, so every caller sorts by the same comparison.
  private sortQueued(jobs: Job[], now: number, inherited: Map<string, number>): Job[] {
    return [...jobs].sort((a, b) =>
      this.before(a, b, now, inherited, false) ? -1 : this.before(b, a, now, inherited, false) ? 1 : 0,
    );
  }

  // Order within a repository: work on a ticket that has begun (a round, a review, a fix, a conflict, an epic review) before a new ticket, so
  // that what was started gets finished; then the root request number (the oldest ticket of its `Part of #n` chain, so sub-issues of an old epic
  // go before a newer standalone ticket); between those two the label priority with aging (effectivePriority: PRIORITY_LABELS set by HUMAN_LOGIN or
  // the control API, the higher first, and a waiting ticket gains priority over time so it cannot be starved); then the lowest own issue number;
  // then the job that was queued first. With PRIORITY_INHERIT a queued ticket that a waiting ticket is held back by ranks with that waiting ticket's
  // priority (`inherited`, keyed "repo#n", see inheritedPriorities): the blocker goes ahead of routine work instead of behind it.
  before(a: Job, b: Job, now: number, inherited: Map<string, number> = new Map(), report = true): boolean {
    const begun = (job: Job) => (job.event.pull_request || job.event.type === 'epic.done' ? 0 : 1);
    if (begun(a) !== begun(b)) return begun(a) < begun(b);
    const priority = (job: Job) =>
      Math.max(
        effectivePriority(job, this.host, now, report),
        inherited.get(ticketKey(job.event.repository.full_name, job.event.issue.number)) ?? -Infinity,
      );
    if (priority(a) !== priority(b)) return priority(a) > priority(b);
    const root = (job: Job) => job.root ?? job.event.issue.number;
    if (root(a) !== root(b)) return root(a) < root(b);
    if (a.event.issue.number !== b.event.issue.number) return a.event.issue.number < b.event.issue.number;
    return a.created < b.created;
  }

  hasRoom(job: Job, now: number): boolean {
    return this.holdOf(job, now) === null;
  }

  // The new limit record owns admission as soon as it exists; the legacy control record still applies until then.
  private activeLimits(now: number): LimitOverrides | undefined {
    if (Object.hasOwn(this.host.jobs.meta, 'limit_override'))
      return activeLimitOverride(this.host.jobs, now)?.overrides;
    return activeRuntimeLimits(this.host.jobs, now)?.values;
  }

  // The limit that keeps a queued job from starting now, checked in this order, or null when it may start: a `pause` or `drain` control hold that matches the job, a tier its factory profile does not allow, the clone breaker (no start while it
  // is open, and only the one half-open trial when its hold has passed), low disk space (DISK_MIN_FREE_GB, running jobs are not touched), the
  // global concurrency, the concurrency its factory profile gives the repository, the budget of its logical factory, the quota hold of its tier (`tier` is that tier), the concurrency of its tier, the hourly limit.
  holdOf(
    job: Job,
    now: number,
    readOnly = false,
  ): {
    reason: 'control' | 'clone_breaker' | 'disk' | 'quota' | 'concurrency' | 'hourly' | 'profile';
    tier?: string;
    scope?: 'global' | 'tier' | 'repository' | 'factory';
    /** With scope factory: the logical factory whose budget holds the job. */
    factory?: string;
  } | null {
    const blocked = controlBlocks(this.host.jobs, job);
    if (!readOnly) this.noteControlGate(job, blocked, now);
    if (blocked) return { reason: 'control' };
    // A route of a tier the repository's factory profile does not allow never starts, whatever is free. It is not moved to another route:
    // the operator chose both, and the queue names the tier. The own tier is judged, before a quota could put the job on its fallback.
    // A held release runs isolated and uses no route, so a profile does not hold it.
    const factory = isHeldRelease(this.host.config, job)
      ? undefined
      : factoryOf(this.host.config.factoryProfiles, job.event.repository.full_name);
    if (factory) {
      const own = this.host.escalationTarget(job) ?? this.host.route(job.label);
      if (!tierAllowed(factory, own.tier)) return { reason: 'profile', tier: own.tier };
    }
    const clone = this.host.cloneBreaker;
    if (readOnly ? clone.wouldBlock(now) : clone.holds() && !clone.trialReady()) return { reason: 'clone_breaker' };
    if (this.host.workspace.holding) return { reason: 'disk' };
    const running = this.host.jobs.list('running');
    const limits = this.activeLimits(now);
    if (running.length >= (limits?.max_concurrent ?? this.host.config.maxConcurrent))
      return { reason: 'concurrency', scope: 'global' };
    const ofRepository = factory?.limits.maxConcurrent ?? null;
    if (
      ofRepository !== null &&
      running.filter((other) => other.event.repository.full_name.toLowerCase() === factory!.repository).length >=
        ofRepository
    )
      return { reason: 'concurrency', scope: 'repository' };
    // A logical factory's own budget, after the global limits and before the quota: an exhausted factory holds only its own jobs.
    const budget = logicalFactoryHold(
      logicalFactoryOf(this.host.config.factoryProfiles, job.event.repository.full_name),
      this.host.jobs.list(),
      running,
      now,
    );
    if (budget) return budget;
    const effective = this.host.effectiveRoute(job, now).route;
    const tier = effective.tier;
    if ((this.cooldowns.get(tier) || 0) > now || !this.host.providerBreaker.canStart(tier))
      return { reason: 'quota', tier };
    const tierLimits = limits?.max_concurrent_per_tier;
    const tierOverride = tierLimits && Object.hasOwn(tierLimits, tier) ? tierLimits[tier] : undefined;
    const tierLimit =
      tierOverride !== undefined && effective.maxConcurrent !== null
        ? Math.min(tierOverride, effective.maxConcurrent)
        : (tierOverride ?? effective.maxConcurrent ?? this.host.config.maxConcurrentPerTier);
    if (running.filter((other) => this.host.tierOf(other) === tier).length >= tierLimit)
      return { reason: 'concurrency', tier, scope: 'tier' };
    const startedLastHour = this.host.jobs
      .list()
      .filter((other) => other.started && other.started > now - 3600000).length;
    if (startedLastHour >= (limits?.max_runs_per_hour ?? this.host.config.maxRunsPerHour)) return { reason: 'hourly' };
    return null;
  }

  // Reads the dependencies fresh from the forge each call, so a later check sees edges added since an earlier one.
  private async deferOnOpenDependencies(job: Job): Promise<'deleted' | 'waiting' | 'clear'> {
    if (
      this.host.config.routes.get(job.label)?.kind !== 'issue' ||
      job.event.pull_request ||
      !this.host.config.forgeAccess
    ) {
      return 'clear';
    }
    const open = await this.host.openDependencies(job.event, job.event.issue.number);
    // The ticket was found deleted (and its jobs dropped): nothing starts for it.
    if (job.status === 'deleted') return 'deleted';
    if (!open.length) return 'clear';
    Object.assign(job, { status: 'waiting', waiting_for: [...open], waiting_for_local: open.local ?? [] });
    this.host.logger.error(
      job.key +
        ' waits for ' +
        open.map((number) => '#' + number).join(', ') +
        ' (dependencies added after it was queued)',
    );
    return 'waiting';
  }

  // HOLD_LABEL, OPERATOR_LABEL or a later BLOCKED_LABEL on the ticket: the job stays queued and the labels are read again a minute later.
  // Labels that cannot be read hold it as well, since a run over a stop is worse than one that starts late.
  private async heldByLabel(job: Job, now: number): Promise<'clear' | 'changed' | 'same'> {
    const { config, forge, logger } = this.host;
    if (
      config.routes.get(job.label)?.kind !== 'issue' ||
      job.event.pull_request ||
      job.event.ci ||
      job.event.bot ||
      !config.forgeAccess
    )
      return 'clear';
    let held: string | null;
    try {
      const issue = await forge.getIssue(job.event.repository.full_name, job.event.issue.number);
      const labels = (Array.isArray(issue?.labels) ? issue.labels : []).map((label: Json) => String(label?.name));
      held = holdingLabel(job, labels, config);
    } catch (error) {
      held = LABELS_UNREADABLE;
      logger.error(job.key + ': could not read the labels before the start:', error.message);
    }
    if (held === null) {
      delete job.held_by;
      return 'clear';
    }
    job.next_try = now + HELD_CHECK_MS;
    if (job.held_by === held) return 'same';
    job.held_by = held;
    if (held !== LABELS_UNREADABLE) logger.error(job.key + ' waits: the ticket carries ' + held);
    return 'changed';
  }

  // The issue a run's history is filed under, matching RunWatcher.captureHistory: a main-red event carries the pull request number in its
  // synthetic issue, so only the exact recorded merge identifies the ticket.
  private historyIssueOf(job: Job): number {
    const event = job.event;
    let issue = event.issue.number;
    if ((this.host.config.routes.get(job.label)?.kind ?? 'issue') === 'main_red') {
      const merge = this.host.jobs.merges.find(
        (entry) =>
          entry.repository.toLowerCase() === event.repository.full_name.toLowerCase() &&
          entry.number === issue &&
          entry.sha === event.ci?.commit_sha,
      );
      const ticket = issueOfBranch(merge?.branch ?? '') ?? 0;
      if (Number.isSafeInteger(ticket) && ticket > 0) issue = ticket;
    }
    return issue;
  }

  // The start line the history block leads with, judged from the job and route the scheduler already knows.
  private promptHistoryCurrent(
    job: Job,
    route: Route,
    laterReview: LaterReviewContext | undefined,
  ): PromptHistory['current'] {
    if (job.event.type === 'epic.done') return 'epic_review';
    if (route.kind === 'ci_failure') return 'ci_fix';
    if (job.event.pull_request && laterReview) return 're_review';
    if (job.event.pull_request && ROUND_KINDS.has(route.kind)) return 'round';
    if (this.host.isPlannerLabel(job.label) && this.plannerTookBack(job)) return 'planner_handback';
    return 'worker';
  }

  // handback.ts files a ticket handed to the planner as `result: 'handback'` with `split_at`; the planner job that follows carries no
  // marker of its own, so the earlier run is what tells the planner it is taking the ticket back.
  private plannerTookBack(job: Job): boolean {
    const prefix = job.key.slice(0, job.key.indexOf(':') + 1);
    return this.host.jobs
      .list()
      .some(
        (run) =>
          run !== job &&
          run.key.startsWith(prefix) &&
          run.result === 'handback' &&
          run.split_at !== undefined &&
          run.created <= job.created,
      );
  }

  async startJob(job: Job, now: number): Promise<boolean> {
    // The dispatch attempt is timed from entry, but a span is emitted only after the eligibility and route checks below pass.
    const candidateAt = this.host.now();
    // A held release never reaches the ordinary route or RunWatcher. This path can only prepare a private draft.
    if (isHeldRelease(this.host.config, job)) {
      if (
        !this.host.config.legacyReleasePreparation ||
        !job.heldRelease ||
        job.event.repository.full_name !== this.host.config.legacyReleasePreparation.repository ||
        job.created <= this.host.config.legacyReleasePreparation.from ||
        job.legacyReleasePrepared ||
        job.legacyReleaseStop ||
        (job.next_try && job.next_try > now)
      )
        return false;
      const configAtStart = this.host.config;
      const canProceed = () =>
        this.host.config === configAtStart &&
        this.host.jobs.list('queued').includes(job) &&
        this.holdOf(job, this.host.now(), true) === null;
      if (!canProceed()) return false;
      const outcome = await advanceLegacyRelease(
        {
          config: this.host.config,
          forge: this.host.forge,
          send: this.host.send,
          canProceed,
        },
        job,
      );
      if (outcome.status === 'deferred') return false;
      if (outcome.status === 'prepared') job.legacyReleasePrepared = true;
      if (outcome.status === 'stop') job.legacyReleaseStop = outcome.reason;
      if (outcome.status === 'retry' || outcome.status === 'pending') {
        const polling = outcome.status === 'pending';
        const field = polling ? 'legacyReleasePolls' : 'legacyReleaseChecks';
        const limit = polling ? 10 : 3;
        const previous = job[field] ?? 0;
        job[field] = Number.isSafeInteger(previous) && previous >= 0 ? Math.min(previous + 1, limit) : limit;
        if (job[field] >= limit) job.legacyReleaseStop = polling ? 'poll_limit' : 'read_limit';
      }
      // Preserve the quarantine/slot, including on uncertain starts, and never tell RunWatcher about this session.
      if (job.legacyReleaseStop || job.legacyReleasePrepared) delete job.next_try;
      else job.next_try = this.host.now() + (outcome.status === 'pending' ? 30_000 : 60_000);
      return true;
    }
    // The binding gate runs after the isolated release branch and before any ordinary broker or conversation request.
    const repositoryKey = job.event.repository.full_name.toLowerCase();
    const credentialEntry = this.host.config.repositoryCredentials?.get(repositoryKey);
    let enrolledForgeUrl: string | undefined;
    if (credentialEntry) {
      const binding = enrolledBinding(this.host.config, repositoryKey);
      if (!binding.ok) {
        this.host.logger.error(job.key + ': start held, repository credentials: ' + binding.reason);
        return false;
      }
      enrolledForgeUrl = binding.url;
    }
    // A direct call must not bypass a control hold.
    if (controlBlocks(this.host.jobs, job)) {
      this.noteControlGate(job, true, now);
      return false;
    }
    const hotfixJob = job.event.type === hotfixWorkerEvent || Object.hasOwn(job, 'hotfixWorker');
    const hotfix = hotfixJob ? readHotfixWorker(job.hotfixWorker) : null;
    if (hotfixJob) {
      const config = this.host.config;
      let valid = false;
      // The hotfix flow is Forgejo-only (FORGEJO_RELEASE_*): its jobs and CI events carry source 'forgejo' and it reads Forgejo's own statuses.
      if (
        hotfix &&
        config.forge === 'forgejo' &&
        config.hotfixHoldFrom != null &&
        job.event.type === hotfixWorkerEvent &&
        job.event.source === 'forgejo' &&
        !job.event.pull_request &&
        !job.event.ci &&
        !job.event.bot &&
        !job.event.epic &&
        config.routes.get(job.label)?.kind === 'issue' &&
        !this.host.isPlannerLabel(job.label) &&
        job.event.repository.full_name.toLowerCase() === hotfix.repository &&
        job.event.issue.number === hotfix.issue &&
        job.event.sender.login?.toLowerCase() === hotfix.authorizedBy &&
        config.humanLogin?.toLowerCase() === hotfix.authorizedBy &&
        config.allowedRepos.has(hotfix.repository) &&
        [...config.releaseRepos.keys()].some((name) => name.toLowerCase() === hotfix.repository) &&
        (config.allowedSenders === null || config.allowedSenders.has(hotfix.authorizedBy))
      ) {
        try {
          valid = (await this.host.forge.branchTip(hotfix.repository, hotfix.branch)) === hotfix.baseSha;
        } catch {
          // A failed observation is not permission to fall back to another base.
        }
      }
      if (!valid) {
        Object.assign(job, { status: 'done', finished: now, result: 'hotfix_base_unverified' });
        this.host.logger.error(
          job.key + ': hotfix worker blocked; authorization or exact release base is no longer verified',
        );
        return true;
      }
    }
    const hotfixPull = job.event.pull_request;
    const reviewBinding = hotfixPull
      ? storedHotfixForPull(this.host.jobs.list(), job.event.repository.full_name, hotfixPull.head_ref)
      : undefined;
    if (reviewBinding !== undefined && hotfixPull) {
      let valid = false;
      const sha = job.event.ci?.commit_sha;
      // Hotfix flow, Forgejo-only like the check above: its CI events carry source 'forgejo'.
      if (reviewBinding && sha && job.event.source === 'forgejo' && job.event.type === 'ci.success') {
        try {
          const pull = await this.host.forge.getPull(reviewBinding.repository, hotfixPull.number);
          valid =
            hotfixPullMatches(reviewBinding, pull, hotfixPull.number, sha) &&
            (await this.host.forge.branchTip(reviewBinding.repository, reviewBinding.branch)) ===
              reviewBinding.baseSha &&
            (await this.host.merger.ciGreen(reviewBinding.repository, sha)) === 'green';
        } catch {
          // A missing observation cannot authorize a hotfix review.
        }
      }
      if (!valid) {
        Object.assign(job, { status: 'done', finished: now, result: 'hotfix_review_unverified' });
        return true;
      }
    }
    if (
      job.event.same_head_review &&
      (!(await this.host.commitGreen(job.event)) || !(await this.host.sameHeadReviewEligible(job.event)))
    ) {
      Object.assign(job, { status: 'done', finished: now, result: 'ineligible' });
      return true;
    }
    // Dependencies are looked at when the job is queued, but an edge may be added afterwards (a ticket labelled before its dependencies were
    // set): look again before a worker starts, so that the order the edges give is kept.
    if ((await this.deferOnOpenDependencies(job)) !== 'clear') return true;
    const held = await this.heldByLabel(job, now);
    if (held !== 'clear') return held === 'changed';
    // WAIT_FOR_SAME_FILES: an older ticket or pull request that changes the same files goes first.
    if (
      this.host.config.waitForSameFiles &&
      this.host.config.routes.get(job.label)?.kind === 'issue' &&
      !job.event.pull_request &&
      !this.host.config.epicLabels.has(job.label)
    ) {
      const blockers = await this.host.waitKeeper.filesBlockers(job);
      if (blockers.length) {
        Object.assign(job, { status: 'waiting', waiting_for_files: blockers });
        this.host.logger.error(
          job.key + ' waits for ' + blockers.map((number) => '#' + number).join(', ') + ' (same files)',
        );
        return true;
      }
      delete job.waiting_for_files;
    }
    // A head that moved while the job waited (or a pull request/ticket that closed) makes the CI outcome stale: it starts no work.
    // A queued fix round also needs a readable head matching the failed commit; an unavailable head defers the job.
    if (job.event.ci && job.event.pull_request) {
      if (await this.host.isStale(job.event)) {
        this.host.jobs.remove(job.id);
        return true;
      }
      if (this.host.config.routes.get(job.label)?.kind === 'ci_failure') {
        let head: string | undefined;
        if (this.host.config.forgeAccess) {
          try {
            const pull = await this.host.forge.getPull(job.event.repository.full_name, job.event.pull_request.number);
            head = pull?.head?.sha;
          } catch (error) {
            this.host.logger.error('could not read the head of #' + job.event.pull_request.number + ':', error.message);
          }
        }
        if (!head) return false;
        if (head !== job.event.ci.commit_sha) {
          this.host.jobs.remove(job.id);
          return true;
        }
      }
    }
    if (
      job.event.ci &&
      this.host.config.routes.get(job.label)?.kind === 'ci_failure' &&
      (await this.host.commitRecovered(job.event))
    ) {
      this.host.jobs.remove(job.id);
      return true;
    }
    const dry = isDry(this.host.config, job.event.repository.full_name);
    // A Git global config file of the run's own, so that two conversations of the same checkout never share what one writes with
    // `git config --global` (a credential helper, an include, a URL rewrite). It lives outside every checkout: created before a
    // clone it must not make the clone directory non-empty, and written after it must not land in the working tree. The path is
    // only a name and is never created here; the first command of the trusted rule exports the path into the shell (OpenHands gives a secret only to commands that name it).
    const gitConfigGlobal = posix.join(this.host.config.workspaceDir, '.gitconfig.d', randomUUID() + '.gitconfig');
    // A managed Epic review starts only when its reviewer's deploy key is verified and its allowlist can be built: otherwise the
    // job stays queued for a human. This runs before the clone-trial claim so a hold neither claims a trial nor a provider lease.
    const repository = job.event.repository.full_name;
    const managed = job.event.type === 'epic.done' && this.host.config.epicManagedRepos.has(repository.toLowerCase());
    let managedReviewer: { profile: string; secrets: Record<string, string> } | undefined;
    if (managed) {
      const identity = await verifyReviewerIdentity(this.host.config, repository, this.host.send);
      const entry = this.host.config.epicReviewers.get(repository.trim().toLowerCase());
      const secrets = entry ? managedReviewerSecrets(this.host.config, repository, gitConfigGlobal) : null;
      if (!identity.ok || !entry || !secrets) {
        const reason = identity.ok ? (entry ? 'reviewer key missing' : 'no reviewer configured') : identity.reason;
        this.host.logger.error(job.key + ': managed Epic review held: ' + reason);
        return false;
      }
      managedReviewer = { profile: entry.profile, secrets };
    }
    // The base a run works against: a pull request's is the forge's answer for it, a ticket's is the one stored at admission.
    // A pull request run whose base cannot be read is refused here, before a trial is claimed and before any prompt is built.
    const base = job.event.pull_request ? await this.pullBaseOf(job.event) : job.base_branch;
    if (job.event.pull_request && !base) {
      Object.assign(job, { status: 'done', finished: now, result: 'pr_base_unreadable' });
      this.host.logger.error(
        job.key + ': pull request run held: its base cannot be read, so nothing is pushed or rebased',
      );
      return true;
    }
    // Only one start may be the half-open trial: claim it before the route is picked and any start side effect, so that a second job
    // in the same pass stays queued. A dry run starts nothing and admits nothing.
    const trial = !dry && this.host.cloneBreaker.holds() && this.host.cloneBreaker.trialReady();
    if (trial && !(await this.host.admitCloneTrial(job.id))) return false;
    let confirmed = false;
    const factory = factoryOf(this.host.config.factoryProfiles, repository);
    const route = routeWithin(this.host.config, repository, this.host.route(job.label));
    // The last round goes to the stronger profile of "escalate_to": same branch, same kind, same prompt and the limits of its own route.
    const target = this.host.escalationTarget(job);
    // A profile that forbids the escalation tier since the job was queued puts the run back on its own route; the status must not say otherwise.
    if (factory && !target) delete job.escalated;
    if (target && !job.escalated) {
      job.escalated = true;
      this.host.logger.error(
        job.key +
          ': round ' +
          this.host.usedFor(job.event, this.host.config.routes.get(job.label)?.kind) +
          ' is escalated to ' +
          route.escalateTo,
      );
      metrics.inc('forgehands_escalated_rounds_total');
    }
    const { route: effective, fellBack, providerFallback } = this.host.effectiveRoute(job, now);
    // An enrolled repository gets only its dedicated role credential, so its role is judged from the original and the effective route
    // before any start side effect. A held start leaves the job queued and no OpenHands request is sent.
    let enrolledSecrets: Record<string, string> | undefined;
    // The grant of a broker-required role. It is revoked when the start does not reach OpenHands (see releaseGrant below).
    let grantLease: { broker: RepositoryGrantBroker; grantId: string } | undefined;
    const releaseGrant = async () => {
      const lease = grantLease;
      grantLease = undefined;
      if (lease)
        await revokeRepositoryGrant(lease.broker, lease.grantId, (line) =>
          this.host.logger.error(job.key + ': ' + line),
        );
    };
    if (credentialEntry) {
      const log = (line: string) => this.host.logger.error(job.key + ': ' + line);
      const planner = this.host.isPlannerLabel(job.label);
      const role = credentialRoleOf({ kind: route.kind, planner, managed });
      const effectiveRole = credentialRoleOf({ kind: effective.kind, planner, managed });
      // A broker-required role gets a grant only from a broker of this instance. A dry run asks no forge for one, so it stays held.
      let grant: RepositoryGrant | undefined;
      const broker = this.grantBrokers.get(REPOSITORY_GRANT_INSTANCE);
      if (role && role === effectiveRole && !dry && broker && credentialEntry[role]?.mode === 'broker-required') {
        const acquired = await acquireRepositoryGrant({
          brokers: this.grantBrokers,
          request: { instance: REPOSITORY_GRANT_INSTANCE, repository: repository.toLowerCase(), role },
          now: this.host.now,
          log,
        });
        if (!acquired.ok) {
          log('start held, repository credentials: ' + acquired.reason);
          if (trial) await this.host.abandonCloneTrial(job.id);
          return false;
        }
        grant = acquired.grant;
        grantLease = { broker, grantId: grant.id };
      }
      const decision = enrolledStartSecrets({
        entry: credentialEntry,
        role,
        effectiveRole,
        forgeUrl: enrolledForgeUrl,
        tokenName: forgeTraits(this.host.config).tokenSecret,
        gitConfigGlobal,
        grant,
      });
      if (!decision.ok) {
        log('start held, repository credentials: ' + decision.reason);
        await releaseGrant();
        if (trial) await this.host.abandonCloneTrial(job.id);
        return false;
      }
      enrolledSecrets = decision.secrets;
    }
    job.fell_back = fellBack;
    if (fellBack)
      this.host.logger.error(
        job.key + ': the tier of its route is out of quota, starting with the fallback route ' + fellBack,
      );
    // PLAN_ANSWER_RESTARTS: a planner run records the dependencies it starts with; an answer later counts only the sub-issues created since (planAnswer).
    // Without a readable forge the snapshot stays out, and planAnswer falls back to the creation dates.
    delete job.deps_before;
    delete job.local_parent_deps;
    if (this.host.isPlannerLabel(job.label) && !job.event.pull_request && this.host.config.forgeAccess) {
      try {
        const before = await this.host.forge.dependencies(job.event.repository.full_name, job.event.issue.number);
        if (Array.isArray(before))
          job.deps_before = before
            .map((issue: Json) => issue.number)
            .filter((number: unknown) => Number.isInteger(number))
            .sort((a: number, b: number) => a - b);
        if (Array.isArray(before))
          job.local_parent_deps = before
            .filter(
              (issue) =>
                issue.dependencyRepository === job.event.repository.full_name.toLowerCase() &&
                issue.state === 'open' &&
                Number.isSafeInteger(issue.number) &&
                issue.number > 0,
            )
            .map((issue: Json) => issue.number)
            .sort((a: number, b: number) => a - b);
      } catch (error) {
        this.host.logger.error(
          'could not read the dependencies of #' + job.event.issue.number + ' before its planner run:',
          error.message,
        );
      }
    }
    // CHECKS_FROM_CI: a review run is given the check result of its head, read from the forge now (see agent/checks.ts).
    const checks =
      this.host.config.checksFromCi &&
      job.event.ci &&
      (job.event.type === 'ci.success' || job.event.type === 'ci.sensitive')
        ? await checkFacts(
            this.host.forge,
            job.event.repository.full_name,
            job.event.ci.commit_sha,
            this.host.logger,
            this.host.config.reviewWithoutCi,
          )
        : null;
    // The advisory findings of the ticket pre-flight are given to a worker's prompt as notes (preflight.ts); blocking ones never get here.
    const notes =
      !job.event.pull_request &&
      this.host.config.routes.get(job.label)?.kind === 'issue' &&
      !this.host.isPlannerLabel(job.label)
        ? await this.host.preflight.notesOf(job.event)
        : [];
    const parentContext =
      this.host.config.runHistoryParentContext &&
      route.kind === 'issue' &&
      !job.event.bot &&
      !job.event.epic &&
      !job.event.pull_request &&
      !this.host.isPlannerLabel(job.label)
        ? await parentHistoryContext(
            this.host.forge,
            this.host.jobs.file,
            job.event.repository.full_name,
            job.event.issue.number,
            now,
            this.host.config.runHistoryDays,
            this.host.secretValues(),
          )
        : '';
    // RUN_HISTORY: refresh the workspace copy before the conversation starts, so the agent can read what earlier runs of this ticket
    // and of its root epic did. The copy is a convenience: a failure is logged and the run starts anyway.
    if (this.host.config.runHistory && this.host.config.workspaceCleanupDir && !job.event.bot && !dry) {
      try {
        await this.host.runHistory.publish({
          workspaceRoot: this.host.config.workspaceCleanupDir,
          repository: job.event.repository.full_name,
          issue: this.historyIssueOf(job),
          ...(job.root !== undefined ? { root: job.root } : {}),
        });
      } catch (error) {
        this.host.logger.error('could not publish run history: ' + (error as Error).message);
      }
    }
    const laterReview = this.laterReviewContext(job.event);
    // The reviews and comments of a worker run are read here, so the worker gets them in its prompt and needs no read path of its own.
    // A failed read is logged by readDiscussion and the run starts without them.
    const discussion = readsDiscussion(job.event, isManagedEpic(job.event, this.host.config))
      ? await readDiscussion(this.host.forge, job.event, this.host.logger)
      : undefined;
    // RUN_HISTORY: the prompt gets only counts and the directory, so a run starts from what earlier runs tried without re-reading
    // transcripts. Reading is best effort: a failure is logged and the run starts without the block.
    let history: PromptHistory | undefined;
    const historyRoot = this.host.config.workspaceCleanupDir;
    if (this.host.config.runHistory && historyRoot && !job.event.bot && !dry) {
      try {
        history = await readPromptHistory({
          fsRoot: historyRoot,
          promptRoot: this.host.config.workspaceDir,
          repository: job.event.repository.full_name,
          issue: this.historyIssueOf(job),
          current: this.promptHistoryCurrent(job, route, laterReview),
          enabled: this.host.config.runHistory,
          isPlannerLabel: (label) => this.host.isPlannerLabel(label),
        });
      } catch (error) {
        this.host.logger.error('could not read run history for the prompt: ' + (error as Error).message);
      }
    }
    const body: Json = {
      workspace: { working_dir: this.host.config.workspaceDir },
      agent_profile_id: managedReviewer ? managedReviewer.profile : effective.profile,
      // An extended run (see iterationStep) gets twice its route's limit once; every other run gets the limit of its route.
      max_iterations: iterationLimitOf(route.maxIterations, job, factory?.limits.maxIterations),
      tags: {
        source: 'forgehands',
        ...(job.event.bot ? { bot: 'dependency' } : { issue: String(job.event.issue.number) }),
        ...(job.event.pull_request ? { pr: String(job.event.pull_request.number) } : {}),
        ...(job.event.ci ? { ci: job.event.type.slice(3) } : {}),
        ...(job.event.epic ? { epic: 'done' } : {}),
        ...(job.event.type === 'pull_request.conflict' ? { conflict: 'default-branch' } : {}),
      },
      initial_message: {
        role: 'user',
        run: true,
        content: [
          {
            type: 'text',
            text:
              (hotfix ? hotfixWorkerRule(hotfix) + '\n' : '') +
              (reviewBinding
                ? 'Hotfix review (trusted rule): review only the bug fix and its regression test against release branch ' +
                  reviewBinding.branch +
                  ' at ' +
                  reviewBinding.baseSha +
                  '. Do not merge or publish.\n'
                : '') +
              buildPrompt(
                job.event,
                this.host.config,
                checks,
                notes,
                laterReview,
                this.revertContext(job.event),
                history,
                base,
                discussion,
                enrolledForgeUrl ? forgeTraits(this.host.config).cloneUrl(enrolledForgeUrl, repositoryKey) : undefined,
              ) +
              handbackLine(job) +
              stallLine(job.event) +
              parentContext,
          },
        ],
      },
    };
    if (route.maxBudget) body.max_budget_per_run = route.maxBudget;
    // A managed Epic review gets its allowlist and nothing else: no agent secret and no route token is looked at.
    if (enrolledSecrets) {
      body.secrets = Object.fromEntries(
        Object.entries(enrolledSecrets).map(([name, value]) => [
          name,
          { kind: 'StaticSecret', value, description: 'Provided by ForgeHands' },
        ]),
      );
    } else if (managedReviewer) {
      body.secrets = Object.fromEntries(
        Object.entries(managedReviewer.secrets).map(([name, value]) => [
          name,
          { kind: 'StaticSecret', value, description: 'Provided by ForgeHands' },
        ]),
      );
    } else {
      // Built per start from the environment; never stored in the ledger.
      // A route's own Forgejo token (the reviewer user) goes to its conversations only, as FORGEJO_TOKEN; no other conversation gets it.
      const claimed = new Set(
        [...this.host.config.routes.values()].map((entry) => entry.forgejoTokenSecret).filter(Boolean),
      );
      const own = route.forgejoTokenSecret ? this.host.config.agentSecrets[route.forgejoTokenSecret] : undefined;
      const tokenSecret = forgeTraits(this.host.config).tokenSecret;
      // GIT_CONFIG_GLOBAL always comes from ForgeHands: a configured value of that name is dropped so that the per-start path wins.
      const secrets = [
        ...Object.entries(this.host.config.agentSecrets || {}).filter(
          ([name]) => name !== 'GIT_CONFIG_GLOBAL' && !claimed.has(name) && !(own && name === tokenSecret),
        ),
        ...(own ? [[tokenSecret, own] as [string, string]] : []),
        ['GIT_CONFIG_GLOBAL', gitConfigGlobal] as [string, string],
      ];
      body.secrets = Object.fromEntries(
        secrets.map(([name, value]) => [name, { kind: 'StaticSecret', value, description: 'Provided by ForgeHands' }]),
      );
    }
    const traceAttempt = () => {
      const origin = this.host.takeJobOrigin(job);
      const queueWait = origin?.context
        ? this.host.tracing.start('dispatch.queue_wait', origin.context, origin.enqueuedAt)
        : undefined;
      const jobSpan = this.host.tracing.start('dispatch.job', queueWait?.context, candidateAt);
      if (origin) queueWait?.end('dequeued', Math.max(candidateAt, origin.enqueuedAt));
      return { origin, jobSpan };
    };
    // Evidence belongs only to a successful conversation from this attempt.
    delete job.scope_launch;
    // A dry run judges and schedules as usual, but starts nothing: the job ends as `dry` with the message the agent would have got.
    // `started` stays set so that the hourly limit and the round count behave as live.
    if (dry) {
      if (factory) job.factory = factoryPin(factory);
      else delete job.factory;
      pinLogicalFactory(job, this.host.config.factoryProfiles);
      Object.assign(job, {
        status: 'dry',
        started: now,
        finished: now,
        result: 'dry',
        dry_prompt: body.initial_message.content[0].text,
      });
      this.host.logger.error(
        'DRY RUN, not started: ' + job.key + ' (' + effective.profile + ', tier ' + effective.tier + ')',
      );
      traceAttempt().jobSpan.end('dry_run');
      return true;
    }
    let jobSpan: TraceSpan | undefined;
    let providerTrial = false;
    let providerConfirmed = false;
    let definitiveProviderStartRejection = false;
    // The dispatch evidence of this attempt: the intent committed before the POST and, once it is definite, its outcome.
    let intentEvent: AuditEvent | undefined;
    let auditRoute = '';
    let auditAttempt = '';
    let auditRevision: string | undefined;
    let startRejected = false;
    let postAttempted = false;
    let dispatchOutcomeRecorded = false;
    try {
      const roundStartHead =
        route.kind === 'pull_request' ? await this.host.deliveryCheck.readRoundHead(job) : undefined;
      const roundFinding = roundStartHead ? await this.host.deliveryCheck.roundFinding(job, roundStartHead) : undefined;
      const reviewer = job.event.same_head_review
        ? await this.host.forgeLoginForToken(body.secrets[forgeTraits(this.host.config).tokenSecret]?.value)
        : undefined;
      // In particular, do not replay this job's own unconfirmed reservation after an ambiguous POST.
      // claim() can recover that owner, but here the previous request may already have reached OpenHands.
      const admission = this.host.providerBreaker.canStart(effective.tier)
        ? await this.host.providerBreaker.claim(effective.tier, job.id)
        : 'held';
      if (admission === 'held') {
        if (trial) await this.host.abandonCloneTrial(job.id);
        await releaseGrant();
        delete job.fell_back;
        return false;
      }
      providerTrial = admission === 'trial';
      // Commit the intent before the POST, so a process that dies mid-start leaves a durable intent without an outcome
      // (an `unpaired_intent` gap) instead of losing the evidence. A dry run returned above and writes no dispatch audit.
      const ordinal = (job.attempts ?? 0) + 1;
      const lateDependencyCheck = !this.host.isPlannerLabel(job.label);
      auditAttempt = auditAttemptId(job, ordinal);
      if (lateDependencyCheck && route.kind === 'issue' && !job.event.pull_request && this.host.config.forgeAccess) {
        const deferrals = this.host.jobs.policyDeferredDispatches(job.event.repository.full_name);
        for (let skipped = 1; deferrals.has(auditAttempt); skipped++) {
          auditAttempt = auditAttemptId(job, ordinal, skipped);
        }
      }
      auditRoute = auditRouteToken(fellBack ?? (target && route.escalateTo ? route.escalateTo : (job.label ?? '')));
      auditRevision = [roundStartHead, job.event.ci?.commit_sha].find((sha) => isExactSha(sha));
      const intent = this.dispatchAuditInput(job, auditRoute, auditAttempt, auditRevision, 'intent', 'requested');
      if (intent) {
        intentEvent = this.recordDispatchAudit(intent);
        if (intentEvent) {
          try {
            await this.host.jobs.persist(now);
          } catch {
            // Best effort: a failed commit must not block the start; the intent stays staged for the next write.
          }
        }
      }
      // Check after provider admission and the durable intent. If clear, there is no further asynchronous work before POST.
      if (lateDependencyCheck && (await this.deferOnOpenDependencies(job)) !== 'clear') {
        if (intentEvent)
          this.recordDispatchOutcome(job, auditRoute, auditAttempt, auditRevision, intentEvent, 'rejected', 'policy');
        // No request was sent. Cancel only the leases this invocation actually acquired.
        if (providerTrial) await this.host.providerBreaker.abandon(effective.tier, job.id).catch(() => undefined);
        if (trial) await this.host.abandonCloneTrial(job.id).catch(() => undefined);
        await releaseGrant();
        delete job.fell_back;
        delete job.deps_before;
        delete job.local_parent_deps;
        return true;
      }
      const attempt = traceAttempt();
      jobSpan = attempt.jobSpan;
      let created: Json;
      let outcome: 'confirmed' | 'client_error' | 'unconfirmed' = 'unconfirmed';
      const startSpan = this.host.tracing.start('openhands.start', jobSpan.context, this.host.now());
      try {
        postAttempted = true;
        const response = await this.host.api(
          'POST',
          '/api/conversations',
          body,
          job.event.repository.full_name,
          undefined,
          startSpan.traceparent(),
        );
        if (!response.ok) {
          // An HTTP answer is a definite refusal except for a timeout (408), where the request may still be running.
          startRejected = response.status !== 408;
          if (response.status >= 400 && response.status < 500 && response.status !== 408) {
            outcome = 'client_error';
            definitiveProviderStartRejection = true;
          }
          throw new Error('HTTP ' + response.status);
        }
        created = (await response.json()) as Json;
        if (!created?.id) throw new Error('response without conversation id');
        startSpan.end('started');
        outcome = 'confirmed';
      } catch (error) {
        startSpan.end('error');
        throw error;
      } finally {
        metrics.inc('forgehands_openhands_start_requests_total', { kind: route.kind, outcome });
      }
      if (intentEvent && outcome === 'confirmed') {
        this.recordDispatchOutcome(job, auditRoute, auditAttempt, auditRevision, intentEvent, 'accepted');
        dispatchOutcomeRecorded = true;
      }
      if (providerTrial) {
        await this.host.providerBreaker.confirm(effective.tier, job.id, created.id);
        providerConfirmed = true;
      }
      if (trial) {
        confirmed = await this.host.confirmCloneTrial(job.id, created.id);
        if (!confirmed) await this.host.abandonCloneTrial(job.id);
      }
      Object.assign(job, {
        status: 'running',
        conversation_id: created.id,
        factory: factory && factoryPin(factory),
        started: now,
        error: undefined,
        round_start_head: roundStartHead,
        round_finding: roundFinding,
        same_head_reviewer: reviewer,
      });
      pinLogicalFactory(job, this.host.config.factoryProfiles);
      if (
        !job.event.bot &&
        !job.event.same_head_review &&
        !this.host.isPlannerLabel(job.label) &&
        ((!job.event.pull_request && route.kind === 'issue') ||
          (job.event.pull_request && route.kind === 'pull_request'))
      ) {
        // Use the secret in the actual payload, not a reconstruction from the tier or the forge account.
        const login = await this.host.forgeLoginForToken(
          body.secrets[forgeTraits(this.host.config).tokenSecret]?.value,
          {
            fresh: true,
            logFailure: false,
          },
        );
        if (login && /^[a-z0-9][a-z0-9_.-]{0,254}$/.test(login)) job.scope_launch = { login };
      }
      // Sticky attribution: only a successful provider-attributed fallback start sets it, and a later start never clears it.
      if (providerFallback) job.provider_fell_back = true;
      // The provider actually started the run, so its recorded retry wait ends now instead of at the scheduled retry time.
      clipProviderRetryWait(job, now);
      // A new conversation gets its own resumes (the fields described Job.resumes belong to the one before).
      delete job.resumes;
      delete job.pause_resumes;
      delete job.resumed_from;
      delete job.resumed_at;
      delete job.resume_pending;
      // The nudge is once per conversation too (see nudgeIfNoBranch).
      delete job.nudged;
      delete job.nudge_settled;
      delete job.nudge_pending;
      delete job.nudge_gave_up;
      this.host.nudger.nudgeChecks.delete(job.id);
      delete job.tokens_seen;
      delete job.tokens_observed;
      // Reported cost belongs to the conversation that ended, never to its replacement.
      delete job.cost;
      delete job.cost_seen;
      this.host.jobs.recordAttempt(this.attemptOf(job, route, effective, fellBack, target, created.id, now));
      metrics.inc('forgehands_runs_started_total', { kind: this.host.route(job.label).kind });
      jobSpan.end(attempt.origin ? 'started' : 'recovered_or_internal');
    } catch (error) {
      jobSpan?.end('error');
      // A definite refusal gets a rejected outcome; a network error, a 408 or an unreadable 2xx record nothing, so the intent stays unpaired.
      if (intentEvent && !dispatchOutcomeRecorded && startRejected) {
        this.recordDispatchOutcome(job, auditRoute, auditAttempt, auditRevision, intentEvent, 'rejected');
        dispatchOutcomeRecorded = true;
      }
      // An unanswered start is not positive evidence: give the trial back, and the existing attempt and retry handling runs as before.
      // An ambiguous POST can already have started the trial remotely; keep its lease until expiry.
      if (providerTrial && !providerConfirmed && definitiveProviderStartRejection)
        await this.host.providerBreaker.abandon(effective.tier, job.id);
      if (trial && !confirmed) await this.host.abandonCloneTrial(job.id);
      // A grant is revoked only when the start did not run: a refusal, or a failure before the request went out. An ambiguous request keeps
      // its grant, which the forge expires.
      if (!postAttempted || startRejected) await releaseGrant();
      job.attempts += 1;
      job.error = error.message;
      this.host.logger.error('starting conversation for ' + job.key + ' failed:', error.message);
      if (job.attempts >= MAX_ATTEMPTS) Object.assign(job, { status: 'failed', finished: now });
      else job.next_try = now + RETRY_BASE_MS * job.attempts;
    }
    return true;
  }
}
