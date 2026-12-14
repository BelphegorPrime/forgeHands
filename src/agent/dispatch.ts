import { reviewEscalationMarker } from '../utils/markers.ts';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Context } from '@opentelemetry/api';
import { DryLog, isDry, isWrite } from '../dry.ts';
import { noTracing, type Tracing } from '../trace.ts';
import type { Forge } from '../forge/index.ts';
import { createForge, createTransport } from '../forge/index.ts';
import { forgeTraits } from '../forge/traits.ts';
import { CLONE_BREAKER_STATES, known, metrics } from '../metrics.ts';
import { collectDigest, collectFixes, digestDue } from '../notify/digest.ts';
import { mentionOf, Notifier, pullUrl } from '../notify/index.ts';
import type { Facts } from '../notify/texts.ts';
import { digestIsEmpty, digestMessage, immediateMessage } from '../notify/texts.ts';
import { planHeldHotfix } from '../release/hotfix/preflight.ts';
import { hotfixWorkerEvent, readHotfixWorker } from '../release/hotfix/worker.ts';
import {
  addReleasePlanAgentJob,
  isReleasePlanAgentJob,
  pollReleasePlanAgent,
  RELEASE_PLAN_AGENT_LABEL,
  startReleasePlanAgent,
} from '../release/plan-agent.ts';
import { prepareReleasePlanReview } from '../release/plan-completion.ts';
import type { AuditInput, AuditOutcome, AuditReasonCode, AuditScope, AuditSourceKey } from '../store/audit.ts';
import type { JobStore } from '../store/jobs.ts';
import type { Issue } from '../types/forge.ts';
import type {
  BodyEditEvent,
  BranchPushEvent,
  BreakerState,
  ControlAction,
  ControlScope,
  DirectConfig,
  Fetch,
  ForgeEvent,
  Job,
  Json,
  Logger,
  NormalizedEvent,
  PushEvent,
  ReleaseAuthorization,
  ReviewRoundRecord,
  Route,
  RouteKind,
} from '../types.ts';
import {
  REVIEW_ESCALATE_LABEL,
  REVIEW_ESCALATION_TEXT_LIMIT,
  REVIEW_FINDING_KEY_LIMIT,
  REVIEW_FINDING_LIMIT,
  REVIEW_HISTORY_LIMIT,
} from '../types.ts';
import { prKey, repositoryOfKey, ticketKey } from '../utils/keys.ts';
import { prAuditCorrelation, safeAudit, ticketAuditCorrelation } from './audit-context.ts';
import { agentBranch, isBotPull, issueOfBranch, pullBranch } from './bot.ts';
import { BranchRefresher } from './branch-refresh.ts';
import type { CloneFailureReport, CloneTrialOutcome } from './clone-breaker.ts';
import { CloneBreaker } from './clone-breaker.ts';
import { applyControl, controlBlocks } from './control.ts';
import {
  type LimitOverrides,
  type LimitRecord,
  persistRuntimeLimits,
  type RuntimeLimitValues,
  writeLimitRecord,
} from './control-limits.ts';
import { DeliveryCheck } from './delivery.ts';
import { epicClosureHeld, holdEpicMergeClose } from './epic-close-hold.ts';
import { EpicGaps } from './epic-gaps.ts';
import { ledgerEpics } from './epic-sweep.ts';
import { HandbackRouter } from './handback.ts';
import { type HandoverDeps, handOver, targetOf, tellHuman, ticketKeyOf } from './handover.ts';
import { IdleReporter } from './idle.ts';
import { classifyCiStatuses, countInfraFailure, INFRA_RETRY_LIMIT } from './infra-failure.ts';
import { InheritDeps } from './inherit-deps.ts';
import { LedgerSync } from './ledger-sync.ts';
import type { VerdictEvidence } from './merge.ts';
import { Merger } from './merge.ts';
import { Nudger } from './nudge.ts';
import type { OperatorEntry } from './operator.ts';
import { isOperatorTicket } from './operator.ts';
import { OperatorInbox } from './operator-inbox.ts';
import { TicketPreflight } from './preflight.ts';
import { ProviderBreaker } from './provider-breaker.ts';
import { RecurringFindings } from './recurring.ts';
import { denyRelease, releaseDecision } from './release-admission.ts';
import { Reminder } from './remind.ts';
import { RevertKeeper } from './revert-keeper.ts';
import { parseReviewEvidence } from './review-evidence.ts';
import { ReviewSweep } from './review-sweep.ts';
import { rootNumber } from './root-age.ts';
import { RunHistory } from './run-history.ts';
import { ACTIVE_STATUSES, isUnstartedDependencyWait, ROUND_KINDS, TERMINAL } from './run-states.ts';
import { RunWatcher } from './run-watcher.ts';
import { Scheduler } from './scheduler.ts';
import { SecurityReview } from './security-review.ts';
import { TicketCleanup } from './ticket-cleanup.ts';
import { WaitKeeper } from './wait-keeper.ts';
import { Workspace } from './workspace.ts';

export { conversationCost, tokenUsage } from './run-states.ts';

// Starts OpenHands conversations for queued issues and keeps the load inside the configured limits.
// Webhook actions that report a change of an issue's or pull request's labels (Forgejo and Gitea send the whole new label list).
const admittedReleases = new WeakMap<ForgeEvent, ReleaseAuthorization>();
const DISPATCH_LOCK_HELD = Symbol('dispatch lock held');
const LABEL_CHANGE_ACTIONS = new Set(['label_updated', 'labeled', 'unlabeled', 'label_cleared']);

/** Open dependency numbers; `local` records the ones verified to belong to this repository. */
export type OpenDependencies = number[] & { local?: number[] };

function localDependencyNumbers(repository: string, dependencies: Issue[]): number[] {
  const own = repository.toLowerCase();
  return dependencies.filter((issue) => issue.dependencyRepository === own).map((issue) => issue.number);
}

/** The audit store takes a bounded lower-case token, never a free-form label, so a configured route label maps onto one deterministically. */
function auditRouteToken(label: string): string {
  const token = label
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 32);
  return /^[a-z]/.test(token) ? token : 'route';
}

/** A numeric forge id from an event field that may be a number or a decimal string; anything else is dropped. */
function auditEventNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

// The scope, correlation id and de-duplicating sourceKey of one delivery. Only numeric ids go in, so a repeated delivery derives the same eventId.
function auditSubject(event: ForgeEvent): { scope: AuditScope; correlationId: string; sourceKey: AuditSourceKey } {
  const repository = event.repository.full_name.toLowerCase();
  const sourceKey: AuditSourceKey = { producer: 'forgejo', repository };
  const comment = auditEventNumber(event.comment?.id) ?? auditEventNumber(event.same_head_review?.comment_id);
  if (comment !== undefined) sourceKey.comment = comment;
  const review = auditEventNumber(event.review?.id);
  if (review !== undefined) sourceKey.review = review;
  if (event.pull_request) {
    const pullRequest = event.pull_request.number;
    sourceKey.pullRequest = pullRequest;
    return {
      scope: { kind: 'pull_request', repository, pullRequest },
      correlationId: prAuditCorrelation(repository, pullRequest),
      sourceKey,
    };
  }
  const issue = event.issue.number;
  sourceKey.issue = issue;
  return {
    scope: { kind: 'ticket', repository, issue },
    correlationId: ticketAuditCorrelation(repository, issue),
    sourceKey,
  };
}

export class Dispatcher {
  config: DirectConfig;
  jobs: JobStore;
  send: Fetch;
  logger: Logger;
  now: () => number;
  current: Promise<void> | null = null;
  private exclusiveTail: Promise<void> = Promise.resolve();
  timer: NodeJS.Timeout | undefined;
  merger: Merger;
  forge: Forge;
  transport: ReturnType<typeof createTransport>;
  dry: DryLog;
  reminder: Reminder;
  notifier: Notifier;
  /** The trace wrapper the webhook and dispatch spans go through; off unless an OTLP endpoint is configured. */
  readonly tracing: Tracing;
  /** The webhook trace context and enqueue time of each job, taken by its first admitted start; never persisted. */
  private jobOrigins = new WeakMap<Job, { context: Context | undefined; enqueuedAt: number }>();
  /** The workspace cleanup and the disk guard (WORKSPACE_CLEANUP_DIR); off unless that is set. */
  workspace: Workspace;
  /** Closes the tickets the forge has closed (LEDGER_SYNC_HOURS); off unless that is set. */
  ledgerSync: LedgerSync;
  /** The ticket pre-flight (TICKET_PREFLIGHT): a worker's ticket that breaks a rule starts no run. See src/agent/preflight.ts. */
  preflight: TicketPreflight;
  /** Hand-backs: a worker run that hands its ticket back by a comment is run again, escalated or sent to the planner. See src/agent/handback.ts. */
  handback: HandbackRouter;
  /** Copies verified local blockers to newly created planner sub-issues. */
  inheritDeps: InheritDeps;
  /** The epic review found the epic open (EPIC_GAP_REPLAN): the planner again, then the human. See src/agent/epic-gaps.ts. */
  epicGaps: EpicGaps;
  /** The reconciler of REVIEW_SWEEP_MINUTES: starts the review of a head that has none in the ledger. */
  sweep: ReviewSweep;
  /** RECURRING_REASON_MIN: counts the NOT OK points of the changes rounds and files a check ticket for a recurring one. See src/agent/recurring.ts. */
  recurring: RecurringFindings;
  /** The digest of this local date is done in memory only: in a dry run (the ledger is not written), or after the ledger refused the date. */
  digestDone: string | undefined;
  /** The tickets the end-to-end suite created ("repo#n", lower case): the ticket watchdog leaves them alone (see exemptE2eTicket). */
  e2eTickets = new Set<string>();
  /** When a job last started (a start of this process counts from its start): the stall alert measures the quiet time from it. */
  lastStart: number;
  /** The shared clone breaker: one sandbox outage holds every new start until one successful trial. Hydrated once in the first pass. */
  cloneBreaker: CloneBreaker;
  readonly providerBreaker: ProviderBreaker;
  cloneBreakerHydrated = false;
  private reviewMutations = new Map<string, Promise<string>>();
  private cloneBreakerMutations: Promise<void> = Promise.resolve();

  nudger: Nudger = new Nudger(this);
  waitKeeper: WaitKeeper = new WaitKeeper(this);
  revertKeeper: RevertKeeper = new RevertKeeper(this);
  branchRefresher: BranchRefresher = new BranchRefresher(this);
  securityReview: SecurityReview = new SecurityReview(this);
  deliveryCheck: DeliveryCheck = new DeliveryCheck(this);
  ticketCleanup: TicketCleanup = new TicketCleanup(this);
  idleReporter: IdleReporter = new IdleReporter(this);
  readonly runHistory: RunHistory;
  private readonly operatorInbox: OperatorInbox;
  private inboxTimer?: NodeJS.Timeout;
  private inboxStartedAt?: number;
  private inboxRead?: Promise<void>;
  private inboxLogins = new Map<string, { login: string; until: number }>();
  private inboxIdentityCursor = 0;
  runWatcher: RunWatcher = new RunWatcher(this);
  scheduler: Scheduler = new Scheduler(this);
  constructor(
    config: DirectConfig,
    jobs: JobStore,
    send: Fetch = fetch,
    logger: Logger = console,
    now: () => number = Date.now,
    notifier?: Notifier,
    tracing: Tracing = noTracing,
  ) {
    this.config = config;
    this.jobs = jobs;
    this.send = send;
    this.logger = logger;
    this.now = now;
    this.tracing = tracing;
    this.runHistory = new RunHistory({
      jobsFile: jobs.file,
      api: (method, path, body, repository) => this.api(method, path, body, repository),
      logger,
      secrets: () => this.secretValues(),
      ticketSource: () => (config.runHistoryTicketSnapshot ? this.forge : undefined),
    });
    this.cloneBreaker = new CloneBreaker(jobs, now, logger);
    this.providerBreaker = new ProviderBreaker(jobs, now, logger);
    this.providerBreaker.onTransition((from, to, tier) =>
      metrics.inc('forgehands_provider_breaker_transitions_total', { from, to, tier }),
    );
    this.lastStart = now();
    this.dry = new DryLog(logger);
    this.transport = createTransport(config, send, this.dry);
    this.forge = createForge(config, (repository, method, path, body, maxBytes, readTotalCount) =>
      this.forgejoCall({ repository: { full_name: repository } }, method, path, body, maxBytes, readTotalCount),
    );
    this.operatorInbox = new OperatorInbox({
      forge: this.forge,
      allowedRepos: [...config.allowedRepos],
      humanLogin: config.humanLogin ?? undefined,
      operatorLabel: config.operatorLabel,
      now,
      logReadFailure: () => logger.error('Operator inbox: an upstream read failed'),
    });
    this.merger = new Merger(config, send, logger, undefined, this.dry);
    this.merger.refreshConflict = (event, pr) => this.branchRefresher.refreshMergeConflict(event, pr);
    // The holds of two-key merges live in the ledger and are timed by the dispatch tick (see pass).
    this.merger.ledger = jobs;
    this.merger.now = now;
    this.merger.securityPending = (repository, number, sha) =>
      this.jobs
        .list(true)
        .some(
          (job) =>
            this.config.routes.get(job.label)?.kind === 'sensitive_review' &&
            job.event.repository.full_name.toLowerCase() === repository.toLowerCase() &&
            job.event.pull_request?.number === number &&
            job.event.ci?.commit_sha === sha,
        );
    this.notifier = notifier ?? Notifier.fromConfig(config, send, logger);
    this.merger.notifier = this.notifier;
    this.reminder = new Reminder(config, jobs, send, logger, this.merger, this.dry);
    this.reminder.notifier = this.notifier;
    this.workspace = new Workspace(config, jobs, { logger, now, notifier: this.notifier });
    this.ledgerSync = new LedgerSync(
      config,
      jobs,
      this.forge,
      logger,
      (ticket) => this.ticketCleanup.markClosed(ticket),
      now,
      (ticket) => this.ticketCleanup.dropDeletedTicket(ticket),
      (repository, number) => this.ticketCleanup.ticketGone(repository, number),
    );
    this.reminder.deleted = (repository, number) => this.ticketCleanup.checkAndDropDeleted(repository, number);
    // The watchdog of STUCK_PR_MINUTES (see ReviewSweep.watchStuck) hands a pull request to a human the same way a round that ran out does.
    this.sweep = new ReviewSweep(
      config,
      jobs,
      this.forge,
      this.merger,
      (event) => this.enqueue(event),
      logger,
      now,
      {
        block: (event, text, why) => this.markForHuman(event, text, why),
        rounds: (event) => this.rounds(event),
        exempt: (repository, number) => this.e2eTickets.has(ticketKey(repository, number)),
        recoverOrphanConflict: (repository, pr) => this.recoverOrphanConflict(repository, pr),
      },
      {
        startReview: (event, epic) => this.startEpicReview(event, epic),
      },
    );
    this.merger.note = (ticket, fact) =>
      this.noteTicket(
        ticket,
        fact === 'merged' ? { merged_at: this.now(), merged_by: 'agent' } : { blocked_at: this.now() },
      );
    this.preflight = new TicketPreflight({
      config,
      jobs,
      forge: this.forge,
      logger,
      now,
      tell: (kind, event, facts) => this.tell(kind, event, facts),
    });
    this.handback = new HandbackRouter({
      config,
      jobs,
      forge: this.forge,
      logger,
      now,
      handOver: (event, text, options) => handOver(this.handoverDeps(), event, text, options),
      note: (event, patch) => this.noteTicket(this.issueKey(event), patch),
      secrets: () => this.secretValues(),
    });
    this.inheritDeps = new InheritDeps(config, this.forge, logger, {
      created: (planner, dependencies) => this.plannerCreated(planner, dependencies),
      isPlanner: (label) => this.isPlannerLabel(label),
    });
    this.epicGaps = new EpicGaps(config, jobs, this.forge, logger, now, {
      hand: (event, text, reason, facts) => this.markForHuman(event, text, reason, facts),
      created: (planner, dependencies) => this.plannerCreated(planner, dependencies),
      isPlanner: (label) => this.isPlannerLabel(label),
      startReview: (event, epic) => this.startEpicReview(event, epic),
    });
    this.recurring = new RecurringFindings(config, jobs, this.forge, logger, now);
  }

  // Facts for the summary on the status page (merged, handed to a human, split), kept on the ticket's newest job. Best effort.
  noteTicket(ticket: string, patch: Parameters<JobStore['noteTicket']>[1]): void {
    if (isDry(this.config, repositoryOfKey(ticket))) return; // nothing really happened in a dry run
    if (this.jobs.noteTicket(ticket, patch))
      this.jobs.persist(this.now()).catch((error) => this.logger.error('persist failed:', error.message));
  }

  // The ledger key of the work on an issue; a dependency bot's pull request has no issue and is kept per pull request ("repo!pr<n>").
  issueKey(event: ForgeEvent): string {
    return ticketKeyOf(event);
  }

  // Follow-up rounds allowed on the work of this event: MAX_ROUNDS per issue, BOT_FIX_ROUNDS per bot pull request.
  roundLimit(event: ForgeEvent): number {
    return event.bot ? this.config.botFixRounds : this.config.maxRounds;
  }

  limitFor(event: ForgeEvent, kind: RouteKind | undefined): number {
    return kind === 'conflict' ? this.config.conflictRounds : this.roundLimit(event);
  }

  usedFor(event: ForgeEvent, kind: RouteKind | undefined): number {
    return kind === 'conflict' ? this.conflictRoundsOf(event) : this.rounds(event);
  }

  static labelsOf(payload: Json, allowedRepos: Set<string>): { key: string; labels: string[] } | null {
    const name = payload?.repository?.full_name;
    // A pull request has its own labels, kept under its own key.
    const pull = payload?.pull_request && !payload?.issue;
    const subject = pull ? payload.pull_request : payload?.issue;
    const number = subject?.number;
    if (typeof name !== 'string' || !allowedRepos.has(name.toLowerCase()) || !Number.isSafeInteger(number)) return null;
    if (!Array.isArray(subject.labels)) return null;
    return {
      key: pull ? prKey(name, number) : ticketKey(name, number),
      labels: subject.labels
        .map((entry: Json) => (typeof entry === 'string' ? entry : entry?.name))
        .filter((value: unknown): value is string => typeof value === 'string'),
    };
  }

  // The labels last seen on the issue of this payload (null when unknown). Read only.
  labelsBefore(payload: Json, allowedRepos: Set<string>): string[] | null {
    const seen = Dispatcher.labelsOf(payload, allowedRepos);
    return seen ? this.jobs.getLabels(seen.key) : null;
  }

  // Remember the labels of this payload. Called once an event has been handled, never when handling failed, so that a
  // retried delivery still sees what changed.
  recordLabels(payload: Json, allowedRepos: Set<string>): void {
    const seen = Dispatcher.labelsOf(payload, allowedRepos);
    if (!seen) return;
    // Who added a priority label: compared with the snapshot before this event, so an unchanged label keeps its first setter. Only a
    // label-change delivery with a known previous snapshot proves an addition and its actor; a first sight (no snapshot) or another event
    // (an edit, an opened or reopened issue) leaves the label without a setter, so it does not count (see priorityOf). Removals always clear.
    let attributed = false;
    if (this.config.priorityLabels.size > 0) {
      const previous = this.jobs.getLabels(seen.key);
      const proves = previous !== null && LABEL_CHANGE_ACTIONS.has(String(payload?.action ?? ''));
      const before = new Set((previous ?? []).map((name) => name.toLowerCase()));
      const now = new Set(seen.labels.map((name) => name.toLowerCase()));
      const sender = String(payload?.sender?.login || '').toLowerCase();
      for (const name of now) {
        if (proves && this.config.priorityLabels.has(name) && !before.has(name))
          attributed = this.jobs.setPrioritySetter(seen.key, name, sender) || attributed;
      }
      for (const name of before) {
        if (!now.has(name)) attributed = this.jobs.clearPrioritySetter(seen.key, name) || attributed;
      }
    }
    const changed = this.jobs.setLabels(seen.key, seen.labels, this.now());
    if (changed || attributed) {
      this.jobs.persist(this.now()).catch((error) => this.logger.error('persist failed:', error.message));
    }
  }

  // Which trigger label does this event start a run for? A label change on an existing issue does not say which label
  // was added, so it is the trigger labels that are new compared with the last labels seen on the issue. Without that
  // knowledge it is the first trigger label that never ran.
  pickLabel(event: ForgeEvent): string | undefined {
    if (!event.label_event) return event.label;
    const base = this.issueKey(event);
    const kind = event.pull_request ? 'pull_request' : 'issue';
    const present = [...this.config.routes.keys()].filter(
      (label) => (this.config.routes.get(label)?.kind || 'issue') === kind && event.issue.labels.includes(label),
    );
    const previous = event.previous_labels;
    if (Array.isArray(previous)) return present.find((label) => !previous.includes(label));
    return present.find((label) => !this.jobs.list().some((job) => job.key === base + ':' + label));
  }

  // The human acted on a pull request (set a label, pushed a commit: the CI run of his commit names him as sender): the follow-up rounds
  // so far no longer count, the pull request starts with a fresh budget, and a block set for used-up rounds comes off. Best effort.
  async humanTookOver(event: ForgeEvent): Promise<void> {
    const login = this.config.humanLogin?.toLowerCase();
    if (!login || !event.pull_request || event.sender?.login?.toLowerCase() !== login) return;
    const base = this.issueKey(event) + ':';
    const spent = this.jobs
      .list()
      .filter(
        (job) =>
          job.key.startsWith(base) && !job.round_reset && ROUND_KINDS.has(this.config.routes.get(job.label)?.kind),
      );
    const review = this.jobs.reviewRounds.get(prKey(event.repository.full_name, event.pull_request.number));
    const resetReview = Boolean(review?.previous || review?.escalation);
    if (review) {
      delete review.previous;
      delete review.escalation;
    }
    if (spent.length || resetReview) {
      for (const job of spent) job.round_reset = true;
      await this.jobs.persist(this.now());
      this.logger.error(this.issueKey(event) + ': ' + login + ' acted on the pull request, the rounds start again');
    }
    // The block (BLOCKED_LABEL) has other causes than used-up rounds too (a review that ended twice without a verdict, an approval that was not
    // trusted, a failed run): none of them outlasts the human looking at the pull request, and a merge refuses while the label is on.
    if (!this.config.forgeAccess) return;
    try {
      const repository = event.repository.full_name;
      const labels = await this.forge.labelsOf(repository, event.pull_request.number);
      for (const label of labels || []) {
        if (label.name === this.config.blockedLabel || label.name === REVIEW_ESCALATE_LABEL)
          await this.forge.removeLabel(repository, event.pull_request.number, label);
      }
    } catch (error) {
      this.logger.error('could not lift the block of #' + event.pull_request.number + ':', error.message);
    }
  }

  /** Internal handoff for a trusted release-evidence adapter. This is not a webhook route and does not start a worker. */
  async stageHeldHotfix(
    input: Pick<Parameters<typeof planHeldHotfix>[0], 'repository' | 'issue' | 'commentId' | 'evidence'>,
    label: string,
  ) {
    return this.exclusive(async () => {
      const config = this.config;
      const { repository, issue, commentId } = input;
      // The hotfix flow is Forgejo-only (FORGEJO_RELEASE_*): it reads Forgejo's native reviews and statuses, so it is not asked of a capability.
      if (
        config.forge !== 'forgejo' ||
        !config.forgeAccess ||
        !config.humanLogin ||
        config.hotfixHoldFrom == null ||
        !config.allowedRepos.has(repository) ||
        ![...config.releaseRepos.keys()].some((name) => name.toLowerCase() === repository) ||
        config.routes.get(label)?.kind !== 'issue' ||
        this.isPlannerLabel(label) ||
        config.epicLabels.has(label) ||
        (config.allowedSenders !== null && !config.allowedSenders.has(config.humanLogin.toLowerCase()))
      )
        return { status: 'ignored' } as const;

      const plan = await planHeldHotfix({
        ...input,
        holdsDirectory: config.dataFile + '.hotfix-holds',
        humanLogin: config.humanLogin,
        enabledFrom: config.hotfixHoldFrom,
        now: this.now(),
      });
      const binding = plan.status === 'planned' ? readHotfixWorker(plan) : null;
      if (!binding || plan.status !== 'planned') return { status: 'unverified' } as const;
      if (plan.createBranch) return { status: 'needs_release_branch' } as const;

      let current: Issue;
      let defaultBranch: string;
      try {
        const [ticket, repo, tip] = await Promise.all([
          this.forge.getIssue(repository, issue),
          this.forge.getRepository?.(repository),
          this.forge.branchTip(repository, binding.branch),
        ]);
        if (
          ticket?.number !== issue ||
          ticket.state !== 'open' ||
          ticket.pull_request != null ||
          !Array.isArray(ticket.labels) ||
          ticket.labels.some((entry) =>
            [config.holdLabel, config.blockedLabel, config.operatorLabel].includes(entry?.name),
          ) ||
          !repo?.default_branch ||
          repo.default_branch === binding.branch ||
          tip !== binding.baseSha
        )
          return { status: 'unverified' } as const;
        current = ticket;
        defaultBranch = repo.default_branch;
      } catch {
        return { status: 'unverified' } as const;
      }

      if (isDry(config, repository)) return { status: 'dry_run' } as const;
      const key = repository + '#' + issue + ':' + label;
      if (
        this.jobs
          .list()
          .some(
            (job) =>
              (job.hotfixWorker?.repository === repository && job.hotfixWorker.commentId === commentId) ||
              (ACTIVE_STATUSES.has(job.status) &&
                job.event.repository.full_name.toLowerCase() === repository &&
                job.event.issue.number === issue),
          )
      )
        return { status: 'duplicate' } as const;

      const job = this.jobs.add({
        key,
        label,
        hotfixWorker: binding,
        status: 'queued',
        created: this.now(),
        event: {
          type: hotfixWorkerEvent,
          source: 'forgejo',
          label,
          repository: {
            full_name: repository,
            clone_url: forgeTraits(config).cloneUrl(config.forgeAccess.url, repository),
            default_branch: defaultBranch,
            html_url: null,
          },
          sender: { login: binding.authorizedBy },
          issue: {
            number: issue,
            title: current.title ?? '',
            body: current.body ?? '',
            comments: current.comments ?? 0,
            html_url: current.html_url ?? null,
            labels: current.labels!.map((entry) => entry.name),
          },
        },
      });
      try {
        await this.jobs.persist(this.now());
      } catch (error) {
        this.jobs.remove(job.id);
        throw error;
      }
      return { status: 'staged' } as const;
    });
  }

  // Only the authenticated webhook boundary may call this entry. Admission does not start a conversation.
  async enqueueRelease(event: ForgeEvent, evidence: ReleaseAuthorization): Promise<{ status: string }> {
    if (
      event.type !== 'issues.labeled' ||
      event.pull_request ||
      event.ci ||
      event.bot ||
      event.native_label_added !== evidence.label ||
      event.label !== evidence.label ||
      evidence.repository !== event.repository.full_name ||
      evidence.issue !== event.issue.number ||
      !Number.isSafeInteger(evidence.issue) ||
      evidence.issue < 1 ||
      !evidence.login ||
      evidence.login !== event.sender?.login?.toLowerCase() ||
      !evidence.deliveryId.trim()
    )
      return { status: 'release_not_confirmed' };

    // Do not carry extra or subsequently changed fields from the caller into the ledger.
    const { repository, issue, label, login, deliveryId } = evidence;
    const authorization = { repository, issue, label, login, deliveryId };
    const { native_label_added: _proof, ...copy } = event;
    return this.exclusive(async () => {
      const decision = releaseDecision(this.config, authorization);
      if (decision === 'ignore') return { status: 'release_ignored' };
      if (decision === 'unauthorized') {
        await denyRelease(this, authorization);
        return { status: 'release_denied' };
      }

      // Check and persist under the same lock, including concurrent deliveries claiming different issue keys.
      if (
        this.jobs
          .list()
          .some(
            ({ releaseAuthorization: stored }) =>
              stored?.deliveryId === deliveryId && stored.repository.toLowerCase() === repository.toLowerCase(),
          )
      )
        return { status: 'release_replay' };
      if (this.jobs.activeByKey(this.issueKey(copy) + ':' + label)) return { status: 'duplicate_job' };

      admittedReleases.set(copy, authorization);
      try {
        return await this.enqueueOne(copy, { wake: false });
      } finally {
        admittedReleases.delete(copy);
      }
    });
  }

  async enqueueReleasePlanAgent(repository: string, issue: number) {
    const status = await this.exclusive(async () => {
      const queued = addReleasePlanAgentJob(this, repository, issue);
      if (queued.status !== 'queued') return queued.status;
      try {
        await this.jobs.persist(this.now());
      } catch (error) {
        this.jobs.remove(queued.job.id);
        throw error;
      }
      return queued.status;
    });
    if (status === 'queued') this.tick().catch(() => this.logger.error('Release plan dispatch failed'));
    return status;
  }

  // A green commit starts every review route (on: ci_success), once per commit each: a second reviewer is a second route. The event names
  // the first one; the others are the same event under their own label.
  async enqueue(input: ForgeEvent, { wake = true } = {}): Promise<{ status: string }> {
    if (input.type === 'release.plan.requested' || input.label?.toLowerCase() === RELEASE_PLAN_AGENT_LABEL)
      return { status: 'ignored' };
    const { native_label_added: _proof, ...event } = input;
    // An operator ticket starts no run, whatever route label it also carries (see agent/operator.ts).
    if (isOperatorTicket(event, this.config)) return this.onOperatorTicket(event);
    if (event.type === 'ci.main_failure') return this.revertKeeper.onMainFailure(event);
    if (event.type !== 'ci.success') {
      const label = this.pickLabel(event);
      const human = this.isHumanReviewAction(event);
      if (event.pull_request && event.type === 'pull_request.labeled') {
        if (
          event.label === REVIEW_ESCALATE_LABEL ||
          (!human &&
            event.issue.labels.includes(REVIEW_ESCALATE_LABEL) &&
            (label !== this.config.changesLabel || (event.label_event && !event.previous_labels)))
        ) {
          if (human) await this.humanTookOver(event);
          return { status: 'review_escalated' };
        }
        if (
          !label &&
          human &&
          this.jobs.reviewRounds.has(prKey(event.repository.full_name, event.pull_request.number))
        ) {
          await this.humanTookOver(event);
        }
      }
      const result =
        event.type === 'pull_request.labeled' && event.pull_request && !event.bot && label === this.config.changesLabel
          ? { status: await this.startChangesRound(event) }
          : await this.enqueueOne(event, { wake });
      // An approval label on a pull request that did not start the merge (the event was taken for a round, or it was a duplicate): said once, so that
      // a silent drop shows in the log and on the status page. A label change that adds the approval reaches approve() (see normalizePullRequest).
      if (
        event.type === 'pull_request.labeled' &&
        event.pull_request &&
        !event.ci &&
        event.issue.labels.includes(this.config.approvedLabel)
      ) {
        this.merger.report(
          event.repository.full_name,
          event.pull_request.number,
          result.status === 'queued' ? 'round_started' : result.status,
          null,
        );
      }
      return result;
    }
    const labels = [...this.config.routes].filter(([, entry]) => entry.kind === 'ci_success').map(([label]) => label);
    const results: { status: string }[] = [];
    for (const label of labels) results.push(await this.enqueueOne({ ...event, label }));
    return (
      results.find((result) => result.status === 'queued') ??
      results.find((result) => result.status === 'deferred') ??
      results[0] ?? { status: 'duplicate_job' }
    );
  }

  async onBodyEdit(event: BodyEditEvent): Promise<string> {
    const label = [...this.config.routes].find(([, route]) => route.kind === 'ci_success')?.[0];
    if (!label) return 'no_review_route';
    let login: string | null | undefined;
    try {
      login = await this.forge.agentLogin?.();
    } catch (error) {
      this.logger.error('could not read agent login:', error.message);
    }
    if (!login) return 'agent_login_unknown';
    if (event.sender.login?.toLowerCase() !== login.toLowerCase()) return 'not_agent_edit';
    const repository = event.repository.full_name;
    const number = event.pull_request;
    let pr: Json;
    try {
      pr = await this.forge.getPull(repository, number);
    } catch (error) {
      this.logger.error('could not read pull request #' + number + ':', error.message);
      return 'pull_unreadable';
    }
    if (!pr || pr.state !== 'open' || pr.merged || pullBranch(pr) !== event.branch) return 'no_open_pull';
    const ticket = issueOfBranch(pullBranch(pr));
    if (
      ticket === null ||
      (pr.head?.repo?.full_name && pr.head.repo.full_name.toLowerCase() !== repository.toLowerCase())
    )
      return 'not_an_agent_branch';
    const sha: string = pr.head.sha;
    if (typeof sha !== 'string' || sha.toLowerCase() !== event.after.toLowerCase()) return 'stale_push';
    const issue = ticket;
    if (this.sweep.activeOn(repository, number, ticketKey(repository, issue))) return 'review_active';
    const verdict = await this.merger.reviewOf(repository, number, sha, true);
    if (verdict.ok || verdict.reason !== 'not_ok') return 'not_not_ok';
    const evidence = verdict.evidence;
    if (
      !evidence ||
      !(this.config.allowedSenders?.has(evidence.author) ?? evidence.author === login.toLowerCase()) ||
      !namesOnlyBody(evidence.body.split('\n'), sha)
    )
      return 'not_body_only';
    const mark = 'bodyrereview:' + ticketKey(repository, number) + '@' + sha;
    if (this.jobs.noted(mark)) return 'rereview_used';
    // Reserve before awaiting CI so concurrent deliveries cannot start another review.
    this.jobs.note(mark);
    await this.jobs.persist();
    const state = await this.merger.ciGreen(repository, sha);
    if (!state) return 'ci_not_green';
    return (
      await this.enqueue({
        ...this.sweep.eventOf(repository, pr, { issue, bot: false }, sha, label, state),
        rereview: true,
      })
    ).status;
  }

  // REVIEW_WITHOUT_CI: a commit arrived on a branch (a push, or a pull request opened or updated). When it is the head of an open pull request of
  // an agent or a listed bot, in a repository that has no CI at that commit, no CI run will ever report, so the review starts as a green run
  // would have: the same event, the same key per commit, the same security review. Anything unclear (the forge cannot be read, the pull request
  // is gone or has moved on) starts nothing; the next event tries again.
  async onBranchPush(event: BranchPushEvent): Promise<string> {
    if (!this.config.reviewWithoutCi || !this.config.forgeAccess) return 'review_without_ci_off';
    const label = [...this.config.routes].find(([, route]) => route.kind === 'ci_success')?.[0];
    if (!label) return 'no_review_route';
    const repository = event.repository.full_name;
    let pr: Json;
    try {
      if (event.pull_request) pr = await this.forge.getPull(repository, event.pull_request);
      else
        pr = (await this.forge.listPulls(repository, { state: 'open', limit: 50 })).find(
          (entry: Json) => pullBranch(entry) === event.branch && entry.state === 'open',
        );
    } catch (error) {
      this.logger.error(
        'could not look for the pull request of ' + repository + ' ' + event.branch + ':',
        error.message,
      );
      return 'pull_unreadable';
    }
    if (!pr || pr.state !== 'open' || pr.merged || pullBranch(pr) !== event.branch) return 'no_open_pull';
    if (pr.head?.repo?.full_name && pr.head.repo.full_name.toLowerCase() !== repository.toLowerCase())
      return 'not_an_agent_branch';
    const bot = isBotPull(
      { authors: this.config.botAuthors, prefixes: this.config.botBranchPrefixes, repos: this.config.botRepos },
      pr,
      repository,
    );
    const ticket = issueOfBranch(pullBranch(pr));
    if (!bot && ticket === null) return 'not_an_agent_branch';
    // As for a CI outcome: an agent's commit counts only from a sender who may trigger runs; a bot is let in by BOT_AUTHORS.
    if (
      !bot &&
      this.config.allowedSenders &&
      !this.config.allowedSenders.has(String(event.sender.login || '').toLowerCase())
    )
      return 'sender_not_allowed';
    const sha: string = pr.head.sha;
    // The head of the pull request is read from the forge; an event for another commit is older or newer news and says nothing about it.
    if (typeof sha !== 'string' || sha.toLowerCase() !== event.after.toLowerCase()) return 'stale_push';
    try {
      const status = await this.forge.commitStatus(repository, sha);
      if (status?.total_count > 0) return 'ci_expected';
    } catch (error) {
      this.logger.error('commit status failed:', error.message);
      return 'ci_unknown';
    }
    if (!(await this.merger.noWorkflows(repository, sha))) return 'ci_expected';
    const number = pr.number;
    const issue = {
      number: bot ? number : ticket!,
      title: String(pr.title || '').slice(0, 1000),
      body: String(pr.body || '').slice(0, 50000),
      html_url: pr.html_url || null,
      comments: Number.isSafeInteger(pr.comments) && pr.comments > 0 ? pr.comments : 0,
      labels: [] as string[],
    };
    const ci: ForgeEvent = {
      type: 'ci.success',
      source: this.forge.kind,
      action: 'no_ci',
      ...(bot ? { bot: true } : {}),
      label,
      repository: event.repository,
      issue,
      pull_request: { number, head_ref: pullBranch(pr), html_url: pr.html_url || null },
      ci: { run_id: null, workflow: '', commit_sha: sha, status: 'no_ci', html_url: null },
      sender: event.sender,
    };
    const result = await this.enqueue(ci);
    // One line per commit that started something; a duplicate (the push and the pull request event of one commit) says nothing more.
    if (result.status === 'queued' || result.status === 'deferred')
      this.logger.error(
        repository + '#' + number + ': no CI in ' + repository + ', reviewing ' + sha.slice(0, 7) + ' without it',
      );
    return result.status;
  }

  // A native review (VERDICT_SOURCE review or both) arrived. An approval asks the merger to look at the reviews of the head commit; the merger
  // decides, so the event itself is only a trigger. A rejection starts the next round, once the reviews of the head commit say so too: a
  // review of somebody who may not request changes (a stranger, an outdated commit) starts nothing.
  async onReview(event: ForgeEvent, approved: boolean): Promise<string> {
    // The review of HUMAN_LOGIN in comment mode (see onHumanReview). Nobody else's review is an event in comment mode.
    if (event.review?.human) return this.onHumanReview(event);
    if (event.type === 'pull_request.review_comment') return 'ignored_review';
    if (approved) return this.approve(event);
    if (!this.config.forgeAccess || !event.pull_request) return 'no_forge_access';
    return this.startChangesRound(event);
  }

  private isHumanReviewAction(event: ForgeEvent): boolean {
    const human = this.config.humanLogin?.toLowerCase();
    return Boolean(event.review?.human || (human && event.sender?.login?.toLowerCase() === human));
  }

  // Serialize distinct deliveries for the same PR: neither a replay nor a mirrored verdict may spend a round twice.
  async startChangesRound(event: ForgeEvent): Promise<string> {
    if (!event.pull_request || event.bot || this.isHumanReviewAction(event)) return this.changesRound(event);
    const key = prKey(event.repository.full_name, event.pull_request.number);
    const active = this.reviewMutations.get(key);
    const next = (active ? active.catch(() => {}) : Promise.resolve()).then(() => this.changesRound(event));
    this.reviewMutations.set(key, next);
    try {
      return await next;
    } finally {
      if (this.reviewMutations.get(key) === next) this.reviewMutations.delete(key);
    }
  }

  private async changesRound(event: ForgeEvent): Promise<string> {
    const native = event.type === 'pull_request.review_rejected' && !event.review?.human;
    const repository = event.repository.full_name;
    const number = event.pull_request?.number;
    const human = this.isHumanReviewAction(event);
    const compare = !human && !event.bot;
    let pr: Json;
    let evidence: VerdictEvidence | undefined;
    if (number && this.config.forgeAccess && (native || compare)) {
      try {
        pr = await this.forge.getPull(repository, number);
        if (pr?.state === 'open' && !pr.merged && pr.head?.sha) {
          const review = await this.merger.reviewOf(repository, number, pr.head.sha, compare);
          if (native && review.reason !== 'changes_requested') return 'ignored_review';
          if (compare) evidence = review.evidence;
        } else if (native) return 'not_open';
      } catch (error) {
        this.logger.error('could not check the review of #' + number + ':', error.message);
        if (native) return 'review_unreadable';
      }
    }
    if (compare && number) {
      const key = prKey(repository, number);
      const record = this.jobs.reviewRounds.get(key);
      if (record?.escalation) {
        if (!record.escalation.posted && pr?.state === 'open' && !pr.merged)
          await this.deliverReviewEscalation(repository, number, record.escalation, true);
        return 'review_escalated';
      }
      if (pr?.labels?.some((label: Json) => label.name === REVIEW_ESCALATE_LABEL)) return 'review_escalated';
      const actor = (event.review?.reviewer || event.sender?.login || '').toLowerCase();
      if (evidence && record?.seen.includes(evidence.id)) return 'duplicate_review';
      if (evidence && actor === evidence.author && evidence.author !== this.config.humanLogin?.toLowerCase()) {
        const gated = await this.observeReview(repository, number, evidence);
        if (gated) return gated;
      }
    }
    // No worker fixes a bot's pull request (BOT_FIX_ROUNDS is 0): a human has to look at it.
    if (native && event.bot && !this.config.botFixRounds) {
      await this.markForHuman(
        event,
        'ForgeHands: a review asks for changes to this dependency update, and no worker fixes bot pull requests. A human has to look at it.',
        'bot_pull_request',
      );
      return 'handed_to_human';
    }
    if (this.config.routes.get(this.config.changesLabel)?.kind !== 'pull_request') return 'no_round_route';
    // The NOT OK points of this round count towards RECURRING_REASON_MIN (off by default; best effort, it never blocks the round).
    if (!event.bot && number && (native || event.review?.human || compare))
      await this.recurring.observe(repository, number);
    return (await this.enqueueOne({ ...event, label: this.config.changesLabel, label_event: false })).status;
  }

  private async observeReview(
    repository: string,
    number: number,
    verdict: VerdictEvidence,
  ): Promise<string | undefined> {
    const key = prKey(repository, number);
    const record = this.jobs.reviewRounds.get(key) ?? { at: this.now(), seen: [] };
    const previous = record.previous;
    const parsed = parseReviewEvidence(verdict.body);
    const normalize = (text: string | null) => text?.trim().replace(/\s+/g, ' ');
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          verdict.author,
          [...new Set(parsed.findings.map((finding) => finding.key))].sort(),
          normalize(parsed.ticketFault),
          normalize(parsed.correctedTicket),
        ]),
      )
      .digest('hex');
    record.at = this.now();
    record.seen = [...record.seen, verdict.id].slice(-REVIEW_HISTORY_LIMIT);
    this.jobs.reviewRounds.set(key, record);
    if (
      previous &&
      previous.head === verdict.head &&
      previous.source !== verdict.source &&
      previous.fingerprint === fingerprint
    ) {
      // Retain the original verdict as the comparison point (and keep its identity within the bounded history).
      record.seen = [...record.seen.filter((id) => id !== previous.id), previous.id].slice(-REVIEW_HISTORY_LIMIT);
      await this.jobs.persist(this.now());
      return 'duplicate_review';
    }
    const findings = parsed.findings
      .filter((finding) => finding.key.length <= REVIEW_FINDING_KEY_LIMIT)
      .slice(0, REVIEW_FINDING_LIMIT);
    const match = findings.find((finding) => previous?.keys.includes(finding.key));
    record.previous = {
      id: verdict.id,
      head: verdict.head,
      source: verdict.source,
      fingerprint,
      keys: findings.map((finding) => finding.key),
      blockingFindings: findings.map((finding) => finding.quote.slice(0, REVIEW_FINDING_KEY_LIMIT)),
      firstHead: previous?.firstHead ?? previous?.head ?? verdict.head,
    };
    if (parsed.ticketFault || match) {
      const quote = (text: string) =>
        '    ' +
        text
          .replace(/[\x00-\x1f\x7f]/g, ' ')
          .replaceAll('@', '@\u200b')
          .slice(0, REVIEW_ESCALATION_TEXT_LIMIT / 2 - 150);
      const text =
        (parsed.ticketFault
          ? 'the reviewer reported a ticket fault:'
          : 'a blocking finding repeated in consecutive verdicts:') +
        '\n\n' +
        quote(parsed.ticketFault ?? match!.quote) +
        (parsed.correctedTicket ? '\n\nProposed correction:\n\n' + quote(parsed.correctedTicket) : '');
      record.escalation = { id: randomUUID(), text, posted: false };
      await this.jobs.persist(this.now());
      await this.deliverReviewEscalation(repository, number, record.escalation);
      return 'review_escalated';
    }
    await this.jobs.persist(this.now());
  }

  private async deliverReviewEscalation(
    repository: string,
    number: number,
    escalation: NonNullable<ReviewRoundRecord['escalation']>,
    retry = false,
  ): Promise<void> {
    const labels = await this.forge.labelsOf(repository, number);
    if (!labels?.some((label) => label.name === REVIEW_ESCALATE_LABEL)) {
      const label = await this.forge.findOrCreateLabel(repository, REVIEW_ESCALATE_LABEL, '#b60205');
      await this.forge.addLabels(repository, number, [label]);
    }
    if (!escalation.id) {
      escalation.id = randomUUID();
      await this.jobs.persist(this.now());
    }
    const marker = reviewEscalationMarker.format(escalation.id);
    const endsWithMarker = (body: string) => {
      const lines = body.split('\n');
      return (
        lines.length > 2 && lines.at(-2) === '' && reviewEscalationMarker.read(lines.at(-1)!)?.[0] === escalation.id
      );
    };
    const login = retry ? await this.forge.agentLogin?.() : null;
    const posted =
      login &&
      (await this.forge.listComments(repository, number, 100)).some(
        (comment) => comment.user?.login?.toLowerCase() === login && endsWithMarker(comment.body),
      );
    if (!posted) {
      await this.merger.remark(
        repository,
        number,
        'This comment was created by an AI agent on behalf of the repository operator. No further changes round was started: ' +
          escalation.text +
          '\n\n' +
          marker,
        false,
        true,
      );
    }
    escalation.posted = true;
    await this.jobs.persist(this.now());
  }

  // In comment mode a review of HUMAN_LOGIN on an agent pull request (see normalizeReview). His request for changes on the
  // head commit starts the changes round, as the changes label does (humanTookOver applies: his action starts the rounds again). An approval or a
  // comment starts nothing and merges nothing: the merge stays driven by the label and the verdict. Anything unclear starts nothing.
  async onHumanReview(event: ForgeEvent): Promise<string> {
    if (event.type !== 'pull_request.review_rejected') return 'human_review_no_round';
    if (!this.config.forgeAccess || !event.pull_request) return 'no_forge_access';
    const repository = event.repository.full_name;
    const number = event.pull_request.number;
    const human = String(this.config.humanLogin || '').toLowerCase();
    let sha: string;
    try {
      const pr = await this.forge.getPull(repository, number);
      if (!pr || pr.state !== 'open' || pr.merged) return 'not_open';
      sha = pr.head.sha;
      // Only his request on the head commit counts: a review of an older commit, or one he has since replaced, says nothing about the head.
      if (!(await this.merger.nativeReviews(repository, number, sha)).changes.includes(human)) return 'ignored_review';
    } catch (error) {
      this.logger.error('could not check the review of #' + number + ':', error.message);
      return 'review_unreadable';
    }
    const review = { ...event.review, reviewer: event.review?.reviewer ?? null, commit: sha };
    // One round per review and head commit: the same review again (a redelivery under another delivery id) starts nothing. The ledger keeps it.
    const base = this.issueKey(event) + ':';
    if (
      this.jobs
        .list()
        .some(
          (job) =>
            job.key.startsWith(base) &&
            job.event.review?.human === true &&
            job.event.review.id === review.id &&
            job.event.review.commit === sha,
        )
    )
      return 'duplicate_review';
    // The approval was given for a commit that is now rejected: it comes off (best effort; the next green commit is reviewed again as usual).
    try {
      const approved = ((await this.forge.labelsOf(repository, number)) || []).find(
        (label) => label.name === this.config.approvedLabel,
      );
      if (approved) {
        await this.forge.removeLabel(repository, number, approved);
        this.logger.error(
          this.issueKey(event) + ': ' + human + ' asked for changes, ' + this.config.approvedLabel + ' is taken off',
        );
      }
    } catch (error) {
      this.logger.error('could not take ' + this.config.approvedLabel + ' off #' + number + ':', error.message);
    }
    return this.startChangesRound({ ...event, review });
  }

  // A comment of HUMAN_LOGIN on an open issue starts the last run of that issue again when that run failed or was handed to the human. The label of
  // that run starts again exactly as if it had just been added (enqueueOne: quota fallback, tiers, same-files and dependency waits all apply). Only
  // the latest run of the issue counts, and only when no run of it is active and the label is still on the issue. At most COMMENT_RESTARTS
  // restarts per issue and label; then one notice on the issue and nothing more. A comment starts at most one run (its id is kept in the ledger).
  async onComment(event: ForgeEvent): Promise<string> {
    const human = this.config.humanLogin?.toLowerCase();
    if (!human || !event.comment || (!this.config.commentRestarts && !this.config.planAnswerRestarts))
      return 'comment_restarts_off';
    if (String(event.comment.login || '').toLowerCase() !== human) return 'not_the_human';
    if (!this.config.forgeAccess) return 'no_forge_access';
    const repository = event.repository.full_name;
    const ticket = this.issueKey(event);
    const commentKey = 'comment:' + ticket + '#' + event.comment.id;
    if (this.jobs.noted(commentKey)) return 'duplicate_comment';
    // The runs of the issue itself: a worker or planner label (kind issue). Round, review and epic runs are not restarted by a comment.
    const runs = this.jobs
      .list()
      .filter((job) => job.key.startsWith(ticket + ':') && this.config.routes.get(job.label)?.kind === 'issue');
    if (runs.some((job) => ACTIVE_STATUSES.has(job.status))) return 'run_active';
    const latest = runs.at(-1);
    // The run that ended last must have failed (any result) or been handed to the human; otherwise the comment may answer a planner (see planAnswer).
    if (!latest || (latest.status !== 'failed' && !latest.blocked_at)) return this.planAnswer(event, runs, commentKey);
    if (!this.config.commentRestarts) return 'comment_restarts_off';
    // Only now the forge is asked: the issue must be open and still carry the label of that run.
    let issue: Json;
    try {
      issue = await this.forge.getIssue(repository, event.issue.number);
    } catch (error) {
      this.logger.error('could not read #' + event.issue.number + ' after a comment:', error.message);
      return 'issue_unreadable';
    }
    if (!issue || issue.state !== 'open' || issue.pull_request) return 'not_open';
    const labels: string[] = (Array.isArray(issue.labels) ? issue.labels : [])
      .map((label: Json) => label?.name)
      .filter((name: unknown): name is string => typeof name === 'string');
    const label = latest.label;
    if (!labels.includes(label)) return 'label_gone';
    const now = this.now();
    const restarts = runs.filter((job) => job.label === label && job.event?.comment).length;
    if (restarts >= this.config.commentRestarts) {
      const noticeKey = 'limit:' + ticket + ':' + label;
      if (!this.jobs.noted(noticeKey)) {
        try {
          await this.commentLimit(event, label, restarts);
        } catch (error) {
          this.logger.error('could not write the notice of ' + ticket + ':', error.message);
          return 'notice_failed';
        }
        this.jobs.note(noticeKey, now);
      }
      this.jobs.note(commentKey, now);
      await this.jobs.persist(now);
      return 'restarts_used_up';
    }
    const result = await this.enqueueOne({
      ...event,
      type: 'issues.labeled',
      label,
      issue: { ...event.issue, labels },
    });
    if (result.status !== 'queued' && result.status !== 'waiting') return result.status;
    this.jobs.note(commentKey, now);
    await this.jobs.persist(now);
    metrics.inc('forgehands_comment_restarts_total');
    this.logger.error(
      repository + '#' + event.issue.number + ': ' + event.comment.login + ' commented, running ' + label + ' again',
    );
    return result.status;
  }

  // A planner label: SPLIT_LABEL or an EPIC_LABEL with a route of kind issue (the planner's run). ai:close has no route, so it is none.
  isPlannerLabel(label: string): boolean {
    return (
      this.config.routes.get(label)?.kind === 'issue' &&
      (label === this.config.splitLabel || this.config.epicLabels.has(label))
    );
  }

  // PLAN_ANSWER_RESTARTS: a planner that finished without sub-issues asked the operator questions (its prompt says so), and his comment answers
  // them: the planner starts again. Only when the newest run of a planner label is done, the issue is open and still carries that label, and it
  // has created no sub-issues: no dependency of the issue that was not there when the planner run started (Job.deps_before). Issues it blocks say
  // nothing about the planner and never stop an answer (see plannerCreated). A planner that is still running is not restarted (the active check in
  // onComment); an unreadable forge or an unclear answer means nothing happens. Once per comment, and at most N times per ticket and label, then one
  // notice on the issue. An answer that starts nothing after a finished planner is logged and counted (ignoredAnswer).
  async planAnswer(event: ForgeEvent, runs: Job[], commentKey: string): Promise<string> {
    const limit = this.config.planAnswerRestarts;
    if (!limit) return 'plan_answers_off';
    const repository = event.repository.full_name;
    const number = event.issue.number;
    const ticket = this.issueKey(event);
    const planner = runs.filter((job) => this.isPlannerLabel(job.label));
    const last = planner.at(-1);
    const label = last?.label;
    // No finished planner is the answer a comment has always got when nothing failed ('no_failed_run').
    if (!label || last!.status !== 'done') return 'no_failed_run';
    let issue: Json;
    let dependencies: unknown;
    try {
      issue = await this.forge.getIssue(repository, number);
      dependencies = await this.forge.dependencies(repository, number);
    } catch (error) {
      this.logger.error('could not read #' + number + ' after a comment, not restarting its plan:', error.message);
      return this.ignoredAnswer(event, 'issue_unreadable');
    }
    if (!issue || issue.state !== 'open' || issue.pull_request) return this.ignoredAnswer(event, 'not_open');
    const labels: string[] = (Array.isArray(issue.labels) ? issue.labels : [])
      .map((entry: Json) => entry?.name)
      .filter((name: unknown): name is string => typeof name === 'string');
    if (!labels.includes(label)) return this.ignoredAnswer(event, 'label_gone');
    if (
      last?.result === 'plan_question' &&
      [this.config.blockedLabel, this.config.holdLabel, this.config.operatorLabel].some((name) => labels.includes(name))
    )
      return this.ignoredAnswer(event, 'plan_stopped');
    // A read that does not give a list is unknown, and unknown means nothing happens.
    if (!Array.isArray(dependencies)) return this.ignoredAnswer(event, 'links_unknown');
    if (this.plannerCreated(last!, dependencies).length) return this.ignoredAnswer(event, 'has_sub_issues');
    const now = this.now();
    const restarts = planner.filter((job) => job.label === label && job.event?.plan_answer).length;
    if (restarts >= limit) {
      const noticeKey = 'planlimit:' + ticket + ':' + label;
      if (!this.jobs.noted(noticeKey)) {
        try {
          await this.planLimit(event, label, restarts);
        } catch (error) {
          this.logger.error('could not write the notice of ' + ticket + ':', error.message);
          return 'notice_failed';
        }
        this.jobs.note(noticeKey, now);
      }
      this.jobs.note(commentKey, now);
      await this.jobs.persist(now);
      return this.ignoredAnswer(event, 'plan_answers_used_up');
    }
    // The comment is the trigger, not part of the run: the COMMENT_RESTARTS line and its count do not apply to it.
    const { comment: answer, ...rest } = event;
    const result = await this.enqueueOne({
      ...rest,
      type: 'issues.commented',
      label,
      plan_answer: true,
      issue: { ...event.issue, labels },
    });
    if (result.status !== 'queued' && result.status !== 'waiting') return result.status;
    this.jobs.note(commentKey, now);
    await this.jobs.persist(now);
    metrics.inc('forgehands_plan_answer_restarts_total');
    this.logger.error(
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

  // The sub-issues the planner run created: the dependencies that were not there when it started. A job without the snapshot (before it existed)
  // counts the dependencies created after the run started, when the forge gives their creation time; without one, every dependency counts.
  plannerCreated(planner: Job, dependencies: Json[]): Json[] {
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
  ignoredAnswer(event: ForgeEvent, reason: string): string {
    metrics.inc('forgehands_comment_ignored_total', { reason });
    this.logger.error(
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

  // The notice that PLAN_ANSWER_RESTARTS is used up: one comment on the issue and a notification, as COMMENT_RESTARTS does.
  // It does not mark the ticket blocked: a blocked newest run is read as a failed one by onComment, and the answers would leave the plan path.
  async planLimit(event: ForgeEvent, label: string, restarts: number): Promise<void> {
    this.tell('blocked', event, { why: 'plan_answer_restarts' });
    await this.forge.addComment(
      event.repository.full_name,
      event.issue.number,
      mentionOf(this.config) +
        'ForgeHands: ' +
        label +
        ' was started again by answers ' +
        restarts +
        ' times already (PLAN_ANSWER_RESTARTS=' +
        this.config.planAnswerRestarts +
        '). Answers start no more runs of it; a human has to look at this issue.',
      'issue',
    );
  }

  // The notice that COMMENT_RESTARTS is used up: one comment on the issue, with the hand-over mention rules (HUMAN_MENTION) and a notification.
  async commentLimit(event: ForgeEvent, label: string, restarts: number): Promise<void> {
    await handOver(
      this.handoverDeps(),
      { ...targetOf(event), number: event.issue.number, pullRequest: false },
      'ForgeHands: ' +
        label +
        ' was started again by comments ' +
        restarts +
        ' times already (COMMENT_RESTARTS=' +
        this.config.commentRestarts +
        '). Comments start no more runs of it; a human has to look at this issue.',
      { reason: 'comment_restarts', label: false, strict: true },
    );
  }

  async forgeLoginForToken(
    token: string | undefined,
    { fresh = false, logFailure = true }: { fresh?: boolean; logFailure?: boolean } = {},
  ): Promise<string | undefined> {
    const access = this.config.forgeAccess;
    if (!access || !token) return;
    try {
      const authenticated =
        !fresh && token === access.token
          ? this.forge
          : createForge(
              this.config,
              createTransport({ ...this.config, forgeAccess: { ...access, token } }, this.send, this.dry),
            );
      return (await authenticated.agentLogin?.())?.trim().toLowerCase() || undefined;
    } catch (error) {
      if (logFailure) this.logger.error('could not resolve configured forge identity:', error.message);
    }
  }

  async enqueueSameHeadReview(job: Job, commentId: number): Promise<boolean> {
    const label = job.round_finding?.route;
    const sha = job.round_start_head;
    const route = label ? this.config.routes.get(label) : undefined;
    if (!label || route?.kind !== 'ci_success' || !sha || !job.event.pull_request || !job.round_finding?.reviewer)
      return false;
    const login = await this.forgeLoginForToken(
      this.config.agentSecrets[route.forgejoTokenSecret ?? forgeTraits(this.config).tokenSecret],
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
    return (await this.enqueueOne(event)).status === 'queued';
  }

  async sameHeadReviewEligible(event: ForgeEvent): Promise<boolean> {
    if (!this.config.forgeAccess || !event.pull_request || !event.ci) return false;
    const repo = event.repository.full_name;
    const number = event.pull_request.number;
    try {
      const pr = await this.forge.getPull(repo, number);
      if (pr?.state !== 'open' || pr.merged || pr.head?.sha !== event.ci.commit_sha) return false;
      const labels = await this.forge.labelsOf(repo, number);
      return Array.isArray(labels) && !labels.some((label) => label.name === this.config.blockedLabel);
    } catch (error) {
      this.logger.error('could not check same-head review eligibility for #' + number + ':', error.message);
      return false;
    }
  }

  /**
   * Best effort only: an audit failure or duplicate must never change whether a run starts, retries or is admitted.
   * `safeAudit` swallows a throw or a refused input, and no call here adds an await.
   */
  private auditDelivery(
    event: ForgeEvent,
    type: 'issue' | 'route',
    outcome: AuditOutcome,
    reasonCode: AuditReasonCode,
    routeLabel?: string,
  ): void {
    const { scope, correlationId, sourceKey } = auditSubject(event);
    const input: AuditInput = {
      sourceKey,
      correlationId,
      repository: event.repository.full_name.toLowerCase(),
      ...(event.pull_request ? { pullRequest: event.pull_request.number } : { issue: event.issue.number }),
      ...(routeLabel !== undefined ? { route: auditRouteToken(routeLabel) } : {}),
      scope,
      actor: 'unknown',
      source: 'forgejo',
      type,
      outcome,
      reasonCode,
      occurredAt: this.now(),
    };
    safeAudit(this.jobs, input, this.logger);
  }

  async enqueueOne(event: ForgeEvent, { wake = true } = {}): Promise<{ status: string }> {
    this.auditDelivery(event, 'issue', 'observed', 'observed');
    const authorization = admittedReleases.get(event);
    if (!authorization && event.label && this.config.routes.get(event.label)?.kind === 'release')
      return { status: 'release_not_admitted' };
    const label = authorization?.label ?? this.pickLabel(event);
    if (!label) {
      this.auditDelivery(event, 'route', 'rejected', 'policy');
      return { status: 'duplicate_job' };
    }
    const route = this.config.routes.get(label);
    if (!route) throw new Error('no route for label ' + label);
    if (route.kind === 'release_plan') return { status: 'ignored' };
    if (route.kind === 'release' && !authorization) return { status: 'release_not_admitted' };
    await this.humanTookOver(event);
    // A body edit asks for a second review of the same head, which the one-job-per-commit rule would drop.
    const key = event.same_head_review
      ? this.issueKey(event) + ':same-head-review:' + event.pull_request!.number + ':' + event.ci!.commit_sha
      : this.issueKey(event) +
        ':' +
        label +
        (event.ci ? ':' + event.ci.commit_sha.slice(0, 8) : '') +
        (event.rereview ? ':rereview' : '');
    if (event.ci ? this.jobs.list().some((job) => job.key === key) : this.jobs.activeByKey(key)) {
      this.auditDelivery(event, 'route', 'rejected', 'policy', label);
      return { status: 'duplicate_job' };
    }
    const kind = route.kind;
    if (
      kind !== 'release' &&
      this.config.epicLabels.has(label) &&
      !event.pull_request &&
      !event.ci &&
      !event.plan_answer &&
      !event.revert_retry &&
      event.type.startsWith('issues.')
    )
      await this.endOriginalPull(event, label);
    if (event.ci) {
      // While an agent still works on the issue (it will push again) the outcome is not acted on, but kept: it is looked at again
      // when that run ends (see releaseDeferred), because CI often finishes seconds before the agent's last step.
      const base = this.issueKey(event) + ':';
      if (this.jobs.list(true).some((job) => job.key.startsWith(base) && this.holdsCiOutcome(job, event))) {
        if (event.same_head_review) return { status: 'busy' };
        const deferred = this.jobs.add({
          key,
          label,
          event: { ...event, label },
          status: 'waiting',
          waiting_for_run: true,
          created: this.now(),
        });
        this.rememberOrigin(deferred);
        this.auditDelivery(event, 'route', 'accepted', 'accepted', label);
        try {
          await this.jobs.persist(this.now());
        } catch (error) {
          this.jobs.remove(deferred.id);
          throw error;
        }
        return { status: 'deferred' };
      }
      // A commit that is no longer the head of the pull request says nothing (the run was replaced by a newer push).
      if (await this.isStale(event)) return { status: 'stale_run' };
    }
    if (kind === 'ci_success' && !(await this.commitGreen(event))) return { status: 'ci_not_green' };
    // A run killed from outside is reported as failure; if the commit is pending or green again there is nothing to fix.
    if (kind === 'ci_failure' && (await this.commitRecovered(event))) return { status: 'ci_not_red' };
    // A red run whose checks failed on a timeout or a runner error says nothing about the code: rerun it a bounded number of times, then hand over once.
    if (kind === 'ci_failure') {
      const handled = await this.handleCiInfrastructure(event);
      if (handled) return handled;
    }
    if (event.pull_request && ROUND_KINDS.has(kind) && this.usedFor(event, kind) >= this.limitFor(event, kind)) {
      await this.roundsUsedUp(event, kind === 'conflict' ? 'CONFLICT_ROUNDS' : 'MAX_ROUNDS');
      return { status: 'rounds_exceeded' };
    }
    // A worker's ticket that breaks the pre-flight rules starts no run (src/agent/preflight.ts). Planners and pull requests are not checked.
    if (
      !event.pull_request &&
      kind === 'issue' &&
      !this.isPlannerLabel(label) &&
      (await this.preflight.rejects(event, label))
    )
      return { status: 'ticket_rejected' };
    // An issue that depends on open issues waits until the last of them closes (Forgejo's issue dependencies).
    const open = !event.pull_request && kind === 'issue' ? await this.openDependencies(event, event.issue.number) : [];
    const root =
      !event.pull_request && !event.ci
        ? await rootNumber(this.forge, event.repository.full_name, event.issue.number, event.issue.body, this.logger)
        : event.issue.number;
    if (
      event.same_head_review &&
      (!(await this.sameHeadReviewEligible(event)) || this.jobs.list().some((job) => job.key === key))
    ) {
      this.auditDelivery(event, 'route', 'rejected', 'policy', label);
      return { status: 'ineligible' };
    }
    // A label webhook and an internally scheduled issue can both pass the first check while the forge reads are in flight.
    if (!event.ci && this.jobs.activeByKey(key)) {
      this.auditDelivery(event, 'route', 'rejected', 'policy', label);
      return { status: 'duplicate_job' };
    }
    const job = this.jobs.add({
      key,
      label,
      event: { ...event, label },
      status: open.length ? 'waiting' : 'queued',
      ...(authorization ? { releaseAuthorization: authorization } : {}),
      ...(open.length ? { waiting_for: [...open], waiting_for_local: open.local ?? [] } : {}),
      ...(root !== event.issue.number ? { root } : {}),
      created: this.now(),
    });
    this.rememberOrigin(job);
    this.auditDelivery(event, 'route', 'accepted', 'accepted', label);
    try {
      await this.jobs.persist(this.now());
    } catch (error) {
      this.jobs.remove(job.id); // not durable: the retried delivery must be able to enqueue it again
      throw error;
    }
    if (open.length) return { status: 'waiting' };
    // The earlier approval does not cover what this run will push or review.
    if (event.pull_request) await this.merger.clearApproval(event);
    if (kind === 'ci_success') await this.securityReview.startSecurityReview(event);
    if (wake) this.tick().catch((error) => this.logger.error('dispatch failed:', error.message));
    return { status: 'queued' };
  }

  // A ticket labelled OPERATOR_LABEL: no run, and the human is told once, when ForgeHands first sees it.
  async onOperatorTicket(event: ForgeEvent): Promise<{ status: string }> {
    const repository = event.repository.full_name;
    if (this.noteOperator(repository, event.issue.number, event.issue.title ?? '')) {
      await this.jobs.persist(this.now());
      this.tellOperator(repository, event.issue.number, event.issue.title ?? '', event.issue.html_url ?? null);
    }
    return { status: 'operator_prerequisite' };
  }

  // Keeps an operator ticket in the ledger until it is closed. True when it was not known before (the human is told then).
  noteOperator(repository: string, number: number, title: string): boolean {
    const key = ticketKey(repository, number);
    if (this.jobs.operatorTickets.has(key)) return false;
    this.jobs.operatorTickets.set(key, {
      repository,
      issue: number,
      title: title.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 300),
      at: this.now(),
    });
    this.logger.error(
      repository +
        '#' +
        number +
        ': an operator prerequisite (' +
        this.config.operatorLabel +
        '), no run starts on it, the human is told',
    );
    return true;
  }

  // One message to the human (kind handover, reason operator_prerequisite) about an operator ticket.
  tellOperator(repository: string, number: number, title: string, link: string | null): void {
    if (!this.notifier.wants('handover')) return;
    this.notifier.notify(
      immediateMessage(this.config.notify.language, 'handover', {
        repository,
        number,
        title,
        link: link ?? undefined,
        why: 'operator_prerequisite',
      }),
      repository,
    );
  }

  // One confirmed clone failure; when it opens the breaker from closed, the incident's one hand-over is claimed and sent.
  reportCloneFailure(report: CloneFailureReport, repository: string): Promise<boolean> {
    return this.mutateCloneBreaker(() => this.cloneBreaker.reportFailure(report), repository);
  }
  admitCloneTrial(owner: string): Promise<boolean> {
    return this.mutateCloneBreaker(() => this.cloneBreaker.admitTrial(owner));
  }
  confirmCloneTrial(owner: string, conversation: string): Promise<boolean> {
    return this.mutateCloneBreaker(() => this.cloneBreaker.confirmTrial(owner, conversation));
  }
  abandonCloneTrial(owner: string): Promise<boolean> {
    return this.mutateCloneBreaker(() => this.cloneBreaker.abandonTrial(owner));
  }
  settleCloneTrial(conversation: string, outcome: CloneTrialOutcome): Promise<boolean> {
    return this.mutateCloneBreaker(() => this.cloneBreaker.settleTrial(conversation, outcome));
  }

  // Keep snapshots and the claim together: a ledger write yields before the mutation returns.
  private mutateCloneBreaker(mutate: () => Promise<boolean>, reportRepository?: string): Promise<boolean> {
    const result = this.cloneBreakerMutations.then(async () => {
      const from = this.cloneBreaker.state();
      const changed = await mutate();
      const to = this.cloneBreaker.state();
      this.cloneTransition(from, to);
      // Any report while open may claim: the claim is idempotent per incident and is retried when an earlier ledger write failed.
      if (reportRepository !== undefined && to === 'open' && (await this.cloneBreaker.claimNotification())) {
        this.tellCloneBreaker(reportRepository);
      }
      return changed;
    });
    this.cloneBreakerMutations = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private cloneTransition(from: BreakerState, to: BreakerState): void {
    if (from === to) return;
    metrics.inc('forgehands_clone_breaker_transitions_total', {
      from: known(from, CLONE_BREAKER_STATES),
      to: known(to, CLONE_BREAKER_STATES),
    });
  }

  // One hand-over per incident: the claim is durable, so a restart or a reopen sends nothing.
  private tellCloneBreaker(repository: string): void {
    if (!this.notifier.wants('handover')) return;
    this.notifier.notify(
      immediateMessage(this.config.notify.language, 'handover', {
        repository,
        number: 0,
        title: 'ForgeHands: new starts are paused',
        why: 'clone_breaker',
      }),
      repository,
    );
  }

  recoverOrphanConflict(repository: string, pr: Json) {
    return this.exclusive(() => this.branchRefresher.recoverOrphanConflict(repository, pr));
  }

  operatorInboxWaiting() {
    return this.operatorInbox.snapshot();
  }

  // Keep the scanner independent of queue locks and notifier settings. Resolve only configured account identities.
  refreshOperatorInbox(): Promise<void> {
    if (this.inboxRead) return this.inboxRead;
    this.inboxRead = this.readOperatorInbox()
      .catch(() => {
        this.logger.error('Operator inbox: refresh failed');
      })
      .finally(() => {
        this.inboxRead = undefined;
      });
    return this.inboxRead;
  }

  private async readOperatorInbox(): Promise<void> {
    if (!this.config.forgeAccess || !this.forge.listIssues) return;
    if (!this.config.humanLogin || !this.forge.listIssueCommentPage) {
      return this.operatorInbox.refresh(undefined);
    }
    const tokens = [
      ...new Set(
        [
          this.config.forgeAccess.token,
          this.config.agentSecrets[forgeTraits(this.config).tokenSecret],
          ...[...this.config.routes.values()]
            .filter((route) => route.kind === 'issue' && route.forgejoTokenSecret)
            .map((route) => this.config.agentSecrets[route.forgejoTokenSecret!]),
        ].filter((token): token is string => Boolean(token)),
      ),
    ];
    const now = this.now();
    const due = tokens.filter((token) => (this.inboxLogins.get(token)?.until ?? -Infinity) <= now);
    const rotated = due.length ? this.inboxIdentityCursor % due.length : 0;
    for (const token of [...due.slice(rotated), ...due.slice(0, rotated)].slice(0, 4)) {
      const login = await this.forgeLoginForToken(token, { fresh: true, logFailure: false });
      if (login) this.inboxLogins.set(token, { login, until: now + 15 * 60_000 });
      else this.logger.error('Operator inbox: an agent identity could not be verified');
    }
    this.inboxIdentityCursor += 4;
    const identities = tokens.map((token) => this.inboxLogins.get(token));
    // An incomplete identity read is not proof that a formerly observed question disappeared.
    const allKnown = identities.every((identity) => identity && identity.until > now);
    return this.operatorInbox.refresh(allKnown ? identities.map((identity) => identity!.login) : undefined);
  }

  // The operator tickets for /status (waiting_for_human): the ones not closed yet, with their titles.
  operatorWaiting(): OperatorEntry[] {
    return [...this.jobs.operatorTickets.values()].map((record) => ({
      repository: record.repository,
      issue: record.issue,
      pr: null,
      since: record.at,
      reason: 'operator_prerequisite',
      title: record.title,
    }));
  }

  // The open operator tickets an issue depends on. A failed read counts as none (the run is judged as it always was).
  async operatorDependencies(repository: string, number: number): Promise<Issue[]> {
    try {
      const dependencies = await this.forge.dependencies(repository, number);
      return (Array.isArray(dependencies) ? dependencies : []).filter(
        (issue) =>
          issue.state === 'open' && (issue.labels || []).some((label) => label.name === this.config.operatorLabel),
      );
    } catch (error) {
      this.logger.error('could not read the dependencies of #' + number + ':', error.message);
      return [];
    }
  }

  // A worker made an operator ticket for what it needs and its ticket depends on it: the ticket waits for it (no hand-back, no retry). The run is
  // not a failed delivery; when the operator ticket is closed, onClosed starts the waiting job again like any other dependent.
  async waitForOperator(job: Job, prerequisites: Issue[]): Promise<void> {
    const repository = job.event.repository.full_name;
    for (const issue of prerequisites) {
      if (this.noteOperator(repository, issue.number, issue.title ?? ''))
        this.tellOperator(repository, issue.number, issue.title ?? '', issue.html_url ?? null);
    }
    Object.assign(job, {
      status: 'waiting',
      waiting_for: prerequisites.map((issue) => issue.number),
      waiting_for_local: localDependencyNumbers(repository, prerequisites),
      started: undefined,
      conversation_id: undefined,
      finished: undefined,
      result: undefined,
    });
    await this.jobs.persist(this.now());
  }

  // A review of the same commit by another reviewer route: it pushes nothing, so the reviewers of one commit run side by side.
  parallelReview(job: Job, event: ForgeEvent): boolean {
    return (
      this.config.routes.get(job.label)?.kind === 'ci_success' &&
      this.config.routes.get(event.label ?? '')?.kind === 'ci_success' &&
      !!event.ci &&
      job.event.ci?.commit_sha === event.ci.commit_sha
    );
  }

  rounds(event: ForgeEvent): number {
    return this.countRounds(event, false);
  }

  conflictRoundsOf(event: ForgeEvent): number {
    return this.countRounds(event, true);
  }

  private countRounds(event: ForgeEvent, conflict: boolean): number {
    const base = this.issueKey(event) + ':';
    return this.jobs.list().filter((job) => job.key.startsWith(base) && this.countsForBudget(job, conflict)).length;
  }

  private roundKindOf(job: Job): RouteKind | undefined {
    return this.config.routes.get(job.label)?.kind;
  }

  // A failure escalation (stage B) is an extra try on the same commit and does not spend either budget.
  countsAsRound(job: Job): boolean {
    return (
      ROUND_KINDS.has(this.roundKindOf(job)) &&
      !job.round_reset &&
      !job.failure_escalation &&
      !job.round_without_commit &&
      !job.scopeHandback
    );
  }

  private countsForBudget(job: Job, conflict: boolean): boolean {
    return (
      this.countsAsRound(job) &&
      (this.roundKindOf(job) === 'conflict') === conflict &&
      !!(job.started || job.status === 'queued' || job.status === 'running')
    );
  }

  // The round this job is: the rounds of its issue that come before it in the ledger (oldest first), plus itself. Only the ledger is read, so it is the same before
  // and after the start. A round whose route has "escalate_to" runs with the profile and tier of that route from ESCALATE_FROM_ROUND on.
  escalationTarget(job: Job): Route | undefined {
    const own = this.config.routes.get(job.label);
    if (!own?.escalateTo) return undefined;
    const target = this.config.routes.get(own.escalateTo);
    // An issue run is escalated only by checkDelivery (no delivery twice): from then on the job is `escalated` and runs on the target.
    if (!job.event.pull_request) return own.kind === 'issue' && job.escalated ? target : undefined;
    if (!ROUND_KINDS.has(own.kind)) return undefined;
    if (job.escalated) return target;
    const base = this.issueKey(job.event) + ':';
    const all = this.jobs.list();
    const before = all
      .slice(0, all.indexOf(job))
      .filter((other) => other.key.startsWith(base) && this.countsForBudget(other, own.kind === 'conflict')).length;
    return before + 1 >= this.config.escalateFromRound ? target : undefined;
  }

  // The tier a job runs in (or will run in): the one of the escalation target for an escalated round.
  tierOf(job: Job): string | undefined {
    if (job.fell_back) return this.config.routes.get(job.fell_back)?.tier;
    return (this.escalationTarget(job) ?? this.config.routes.get(job.label))?.tier;
  }

  // Whether another job of the issue keeps a CI outcome back (see releaseDeferred): an agent that works or is about to work on it will push
  // again. A kept outcome, a review that may run beside it and a job that never started because it waits on open dependencies do not:
  // such a job may wait for a ticket that only closes after this pull request is reviewed.
  holdsCiOutcome(job: Job, event: ForgeEvent): boolean {
    return !job.waiting_for_run && !this.parallelReview(job, event) && !isUnstartedDependencyWait(job);
  }

  // The route a job starts with: the escalation target or its own route; when the tier of that is on a quota hold and the route has a
  // "fallback_to" whose tier is free, the fallback route (profile and tier; the limits, branch, kind and prompt stay those of the own route).
  effectiveRoute(job: Job, now: number): { route: Route; fellBack?: string; providerFallback?: boolean } {
    const base = this.escalationTarget(job) ?? this.route(job.label);
    const breakerHeld = !this.providerBreaker.canStart(base.tier);
    if (base.fallbackTo && (breakerHeld || (this.scheduler.cooldowns.get(base.tier) || 0) > now)) {
      const fallback = this.config.routes.get(base.fallbackTo);
      if (
        fallback &&
        this.providerBreaker.canStart(fallback.tier) &&
        (this.scheduler.cooldowns.get(fallback.tier) || 0) <= now
      ) {
        const providerFallback = breakerHeld || this.scheduler.providerHoldActive(base.tier, now);
        return providerFallback
          ? { route: fallback, fellBack: base.fallbackTo, providerFallback }
          : { route: fallback, fellBack: base.fallbackTo };
      }
    }
    return { route: base };
  }

  // The wire of the dispatcher's forge: every call it makes passes here (and below that, through the dry run gate of the transport).
  forgejoCall(
    event: { repository: { full_name: string } },
    method: string,
    path: string,
    body?: unknown,
    maxBytes?: number,
    readTotalCount?: (header: string | null) => void,
  ): Promise<Json> {
    return this.transport(event.repository.full_name, method, path, body, maxBytes, readTotalCount);
  }

  // The reviewer approved the pull request (label): merge it when the operator's policy for the repository allows.
  async approve(event: ForgeEvent): Promise<string> {
    if (Array.isArray(event.previous_labels) && event.previous_labels.includes(this.config.approvedLabel)) {
      this.merger.report(event.repository.full_name, event.pull_request?.number ?? 0, 'already_approved', null);
      return 'already_approved';
    }
    const repository = event.repository.full_name;
    const number = event.pull_request?.number;
    if (number && this.jobs.reviewRounds.get(prKey(repository, number))?.previous) {
      // A verdict can end the streak even when merge policy or a label prevents the merge check.
      try {
        const pr = await this.forge.getPull(repository, number);
        if (pr?.state === 'open' && !pr.merged && pr.head?.sha)
          await this.merger.reviewOf(repository, number, pr.head.sha);
      } catch (error) {
        this.logger.error('could not check the review of #' + number + ':', error.message);
      }
    }
    return this.merger.handle(event);
  }

  // The open issues the given issue depends on. Without Forgejo access, or when the call fails, none: the issue is not held back.
  // A 404 here is not a read error: the ticket's own read tells a deleted ticket (its waiting jobs are dropped, and a job of it is `deleted` when the
  // caller looks again) from a ticket without dependencies (nothing to wait for). Only a 404 of the ticket itself counts as deleted.
  async openDependencies(event: NormalizedEvent, number: number): Promise<OpenDependencies> {
    if (!this.config.forgeAccess) return [];
    try {
      const dependencies = await this.forge.dependencies(event.repository.full_name, number);
      // An issue marked deleted in the forge (see LedgerSync) cannot be waited for, whatever the dependency list still says.
      const open = (Array.isArray(dependencies) ? dependencies : []).filter(
        (issue) =>
          issue.state === 'open' && !this.jobs.isDeletedInForge(event.repository.full_name + '#' + issue.number),
      );
      const numbers: OpenDependencies = open.map((issue) => issue.number);
      numbers.local = localDependencyNumbers(event.repository.full_name, open);
      return numbers;
    } catch (error) {
      if (/HTTP 404\b/.test(error.message) && !('pull_request' in event && event.pull_request)) {
        await this.ticketCleanup.checkAndDropDeleted(event.repository.full_name, number);
        return [];
      }
      this.logger.error('could not read the dependencies of #' + number + ':', error.message);
      return [];
    }
  }

  private e2eQuiescing = false;

  // Only interrupted-fixture startup recovery calls this, before intake and before touching its branches.
  async quiesceE2eJobs(repository: string, tickets: readonly number[], pulls: readonly number[]): Promise<void> {
    if (this.timer || this.current || this.cloneBreakerHydrated || this.e2eQuiescing)
      throw new Error('E2E quiescence requires startup before dispatch');
    const selected = this.ticketCleanup.e2eJobs(repository, tickets, pulls);
    if (!selected.length) return;
    if (isDry(this.config, repository)) throw new Error('E2E quiescence cannot verify active jobs in dry-run mode');

    const matched = new Set(selected);
    const otherConversations = new Set(
      this.jobs
        .list(true)
        .filter((job) => !matched.has(job))
        .map((job) => job.conversation_id),
    );
    const groups = new Map<string, Job[]>();
    for (const job of selected) {
      const id = job.conversation_id;
      if (!id) {
        if (job.status === 'running') throw new Error('Cannot verify a running E2E job without a conversation ID');
        continue;
      }
      if (!id.trim() || id === '.' || id === '..') throw new Error('Cannot verify an invalid E2E conversation ID');
      if (otherConversations.has(id))
        throw new Error('Cannot quiesce an E2E conversation shared with an unrelated active job');
      const group = groups.get(id) ?? [];
      group.push(job);
      groups.set(id, group);
    }

    const persistOrRestore = async (rows: readonly Job[], change: () => Promise<void>): Promise<void> => {
      const before = rows.map((row) => ({ row, saved: { ...row } }));
      try {
        await change();
      } catch (error) {
        // Failed persistence must not make these rows disappear from the next startup recovery attempt.
        for (const { row, saved } of before) {
          for (const key of Object.keys(row) as (keyof Job)[])
            if (!Object.hasOwn(saved, key)) delete (row as Partial<Job>)[key];
          Object.assign(row, saved);
        }
        throw error;
      }
    };
    const clearDispatchMetadata = (job: Job): void => {
      delete job.waiting_for;
      delete job.waiting_for_files;
      delete job.waiting_for_run;
      delete job.next_try;
      delete job.retry_at;
    };
    const timeout = Math.min(this.config.timeoutMs, 5000);
    const active = new Set(['running', 'starting', 'queued', 'pending']);
    this.e2eQuiescing = true;
    try {
      const unstarted = selected.filter((job) => !job.conversation_id);
      await persistOrRestore(unstarted, async () => {
        unstarted.forEach(clearDispatchMetadata);
        await this.ticketCleanup.dropUnstartedE2eJobs(unstarted);
      });
      for (const [id, rows] of groups) {
        const path = '/api/conversations/' + encodeURIComponent(id);
        const inactive = async (): Promise<string | undefined> => {
          const response = await this.api('GET', path, undefined, repository, timeout);
          if (response.status === 404) return 'deleted';
          if (!response.ok) throw new Error('Could not read E2E conversation state (HTTP ' + response.status + ')');
          const data = (await response.json()) as { execution_status?: unknown; status?: unknown } | null;
          const state = data?.execution_status || data?.status;
          if (typeof state === 'string' && (state === 'idle' || TERMINAL.has(state))) return state;
          if (typeof state === 'string' && active.has(state)) return undefined;
          throw new Error('Cannot verify unknown E2E conversation state');
        };
        let stopped = await inactive();
        if (!stopped) {
          const pause = await this.api('POST', path + '/pause', undefined, repository, timeout);
          if (!pause.ok && pause.status !== 404)
            throw new Error('Could not pause E2E conversation (HTTP ' + pause.status + ')');
          // Both a successful pause request and a pause 404 need independent proof from GET.
          for (let poll = 0; poll < 8 && !stopped; poll += 1) {
            if (poll) await sleep(250);
            stopped = await inactive();
          }
        }
        if (!stopped) throw new Error('Timed out waiting for E2E conversation inactivity');
        const now = this.now();
        // One provider conversation may have several E2E rows. Keep one terminal digest after inactivity is proved.
        await this.runWatcher.captureHistory(
          rows[0]!,
          stopped === 'idle' || stopped === 'paused' ? 'interrupted' : stopped,
          now,
        );
        await persistOrRestore(rows, async () => {
          for (const row of rows) {
            Object.assign(row, {
              status: 'deleted',
              finished: now,
              result: 'dropped: interrupted E2E conversation verified inactive',
            });
            clearDispatchMetadata(row);
          }
          await this.jobs.persist(now);
        });
      }
    } finally {
      this.e2eQuiescing = false;
    }
  }

  // A ticket the end-to-end suite created is left to the suite: the ticket watchdog does not restart or block it (src/e2e, ReviewSweep.watchStalled).
  // It is kept for the life of the process; a closed ticket is no candidate of the watchdog anyway.
  exemptE2eTicket(repository: string, number: number): void {
    this.e2eTickets.add(ticketKey(repository, number));
  }

  // An epic: an issue with an epic label, or one the ledger knows as an epic (it had a run of an epic label or of the epic review, see epic-sweep.ts).
  // An epic that carries another label (ai:changes after an earlier review) is an epic all the same.
  isEpic(repository: string, issue: Json): boolean {
    if ((issue.labels || []).some((label: Json) => this.config.epicLabels.has(label.name))) return true;
    return ledgerEpics(this.config, this.jobs, repository).numbers.has(issue.number);
  }

  // An issue closed: what depended on it may start now (a waiting job), and an epic whose last dependency this was is reviewed.
  async onClosed(event: ForgeEvent): Promise<string> {
    const ticket = ticketKey(event.repository.full_name, event.issue.number);
    if (this.jobs.operatorTickets.delete(ticket)) await this.jobs.persist(this.now());
    await this.ticketCleanup.markClosed(ticket);
    this.noteTicket(ticket, { closed_seen_at: this.now() });
    if (!this.config.forgeAccess) return 'no_forge_access';
    await this.waitKeeper.releaseFileWaitsNow();
    let blocked: Json;
    try {
      blocked = await this.forge.blocks(event.repository.full_name, event.issue.number);
    } catch (error) {
      this.logger.error('could not read what #' + event.issue.number + ' blocks:', error.message);
      return 'blocks_unknown';
    }
    const outcome: string[] = [];
    let changed = false;
    for (const target of Array.isArray(blocked) ? blocked : []) {
      if (target.state !== 'open') continue;
      if ((await this.openDependencies(event, target.number)).length) continue;
      const base = ticketKey(event.repository.full_name, target.number) + ':';
      const waiting = this.jobs.list(true).filter((job) => job.status === 'waiting' && job.key.startsWith(base));
      if (waiting.length) {
        for (const job of waiting) {
          job.status = 'queued';
          delete job.waiting_for;
        }
        outcome.push('started #' + target.number);
        changed = true;
      } else if (this.isEpic(event.repository.full_name, target)) {
        if (await this.startEpicReview(event, target)) {
          outcome.push('epic #' + target.number + ' review');
          changed = true;
        }
      }
    }
    if (changed) {
      await this.jobs.persist(this.now());
      this.tick().catch((error) => this.logger.error('dispatch failed:', error.message));
    }
    return outcome.join(', ') || 'nothing_ready';
  }

  // A pull request of an agent issue (branch ai/issue-<n>) that was merged by somebody else (a human, for protected paths) leaves its ticket
  // open, because the agents' pull request texts do not always say "Closes #n"; the tickets that wait for it then wait for ever. After a
  // push to the default branch, close the tickets whose agent pull request was merged into it. Closing sends the usual "issue closed"
  // event, which starts what waits. Best effort.
  async closeMergedTickets(event: PushEvent): Promise<number> {
    if (!this.config.forgeAccess) return 0;
    await this.waitKeeper.releaseFileWaitsNow();
    const repository = event.repository.full_name;
    let closed = 0;
    try {
      const pulls = await this.forge.listPulls(repository, { state: 'closed', sort: 'recentupdate', limit: 20 });
      for (const pr of Array.isArray(pulls) ? pulls : []) {
        const reverted = /^ai\/revert-(\d+)$/.exec(pullBranch(pr));
        if (
          reverted &&
          pr.merged &&
          (!event.repository.default_branch || !pr.base?.ref || pr.base.ref === event.repository.default_branch)
        ) {
          await this.revertKeeper.markRevertedMerge(repository, Number(reverted[1]), Number(pr.number));
          closed += (await this.revertKeeper.revertMerged(repository, pr, Number(reverted[1]))) ? 1 : 0;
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
        if (this.revertKeeper.revertOf(repository, Number(pr.number))) continue;
        const number = issueNumber;
        const issue = await this.forge.getIssue(repository, number).catch((error: unknown) => {
          if (!epicClosureHeld(this.config, repository)) throw error;
          this.logger.error(
            repository + '#' + number + ': holding merge-driven close; Epic classification unavailable',
          );
          return null;
        });
        if (issue && issue.state === 'closed' && !issue.pull_request) {
          await this.ticketCleanup.markClosed(ticketKey(repository, number));
          this.noteTicket(ticketKey(repository, number), { closed_seen_at: this.now() });
        }
        if (!issue || issue.state !== 'open' || issue.pull_request) continue;
        if (await holdEpicMergeClose(this.config, this.forge, this.jobs, repository, number, this.logger, issue))
          continue;
        // The ticket was seen closed after this merge: it is open again because somebody reopened it, which a later push must not undo.
        if (this.closedSinceMerge(ticketKey(repository, number), Date.parse(pr.merged_at as string))) continue;
        // A forge may refuse to close the ticket (Forgejo answers 412 while issues it depends on are open). That must neither stop the other
        // tickets of this pass nor repeat every push (and comment every time): the refusal is remembered for six hours.
        const ticket = ticketKey(repository, number);
        if ((this.ticketCleanup.closeRefused.get(ticket) || 0) > this.now()) continue;
        try {
          await this.forge.closeIssue(repository, number);
        } catch (error) {
          this.ticketCleanup.closeRefused.set(ticket, this.now() + 6 * 3600000);
          this.logger.error(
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
        await this.forge.addComment(
          repository,
          number,
          'ForgeHands: closed, the pull request #' + pr.number + ' for this ticket is merged.',
          'issue',
        );
        await this.ticketCleanup.markClosed(ticket);
        this.noteTicket(ticket, { closed_seen_at: this.now() });
        this.noteTicket(ticket, { merged_at: Date.parse(pr.merged_at as string) || this.now(), merged_by: 'human' });
        closed += 1;
      }
    } catch (error) {
      this.logger.error('could not close the tickets of merged pull requests:', error.message);
    }
    return closed;
  }

  // Whether the ledger saw the ticket closed after its pull request was merged at `mergedAt`.
  private closedSinceMerge(ticket: string, mergedAt: number): boolean {
    if (!Number.isFinite(mergedAt)) return false;
    return this.jobs
      .list()
      .some((job) => job.key.toLowerCase().startsWith(ticket + ':') && (job.closed_seen_at ?? 0) >= mergedAt);
  }

  // The worker label of the ticket's last run: the trigger that starts it again (an issue route, not a planner's label; the newest run wins).
  lastRunLabel(repository: string, issue: number): string | undefined {
    const runs = this.jobs
      .list()
      .filter(
        (job) =>
          job.key.startsWith(repository + '#' + issue + ':') && this.config.routes.get(job.label)?.kind === 'issue',
      );
    return runs.at(-1)?.label;
  }

  // Prefer the previous worker on this issue. Otherwise prefer the configured normal entry route, not a fallback or escalation.
  plannerWorkerLabel(planner: Job): string | undefined {
    const prefix = this.issueKey(planner.event) + ':';
    const eligible = (label: string) => this.config.routes.get(label)?.kind === 'issue' && !this.isPlannerLabel(label);
    const previous = this.jobs
      .list()
      .findLast(
        (run) =>
          run.key.startsWith(prefix) &&
          run.started !== undefined &&
          run.created <= planner.created &&
          eligible(run.label),
      );
    if (previous) return previous.label;
    if (eligible('ai:ready')) return 'ai:ready';
    const secondary = new Set(
      [...this.config.routes.values()].flatMap((route) => [route.fallbackTo, route.escalateTo]),
    );
    const defaults = [...this.config.routes.keys()].filter((label) => eligible(label) && !secondary.has(label));
    return defaults.length === 1 ? defaults[0] : undefined;
  }

  plannerReturnedToWorker(job: Job): boolean {
    const prefix = this.issueKey(job.event) + ':';
    return this.jobs
      .list()
      .some(
        (run) =>
          run !== job &&
          run.key.startsWith(prefix) &&
          run.result === 'plan_back_to_worker' &&
          run.created <= job.created,
      );
  }

  // The secret values a comment must not contain (AGENT_SECRETS, the forge token, the Epic reviewer
  // deploy keys read from the environment and the reviewer metadata token). Values never appear in errors.
  secretValues(): string[] {
    const reviewerKeys = [...(this.config.epicReviewers?.values() ?? [])].map((entry) => process.env[entry.keySecret]);
    return [
      ...Object.values(this.config.agentSecrets || {}),
      this.config.forgeAccess?.token,
      this.config.epicReviewerMetadataToken,
      ...reviewerKeys,
    ].filter((value): value is string => typeof value === 'string' && value.length > 0);
  }

  // All dependencies of the epic are closed: have it reviewed (and closed when its criteria are met). Once per run.
  async onEpicReviewRequest(event: ForgeEvent): Promise<string> {
    const human = this.config.humanLogin?.toLowerCase();
    if (
      event.type !== 'issues.commented' ||
      event.pull_request ||
      !human ||
      !event.comment?.id ||
      event.comment.login?.toLowerCase() !== human ||
      !this.config.forgeAccess ||
      !this.epicReviewRoute()
    )
      return 'ignored';
    const repository = event.repository.full_name;
    const number = event.issue.number;
    const commentKey = 'epic-review-request:' + this.issueKey(event) + '#' + event.comment.id;
    if (this.jobs.noted(commentKey) || this.epicReviewActive(repository, number)) return 'ignored';

    let epic: Json;
    let children: { number: number; title: string }[];
    let branch: string;
    let headSha: string;
    try {
      epic = await this.forge.getIssue(repository, number);
      if (!epic || epic.number !== number || !['open', 'closed'].includes(epic.state))
        throw new Error('invalid issue response');
      if (epic.state !== 'open' || epic.pull_request || epic.is_pull) return 'ignored';
      if (!Array.isArray(epic.labels) || epic.labels.some((label: Json) => typeof label?.name !== 'string'))
        throw new Error('invalid issue labels');
      if (
        !this.isEpic(repository, epic) ||
        epic.labels.some(
          (label: Json) => label.name === this.config.blockedLabel || label.name === this.config.holdLabel,
        )
      )
        return 'ignored';
      const dependencies = await this.forge.dependencies(repository, number);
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
      const repo = await this.forge.getRepository?.(repository);
      if (typeof repo?.default_branch !== 'string' || !repo.default_branch.trim())
        throw new Error('missing default branch');
      branch = repo.default_branch;
      const tip = await this.forge.branchTip(repository, branch);
      if (typeof tip !== 'string' || !/^[0-9a-f]{40,64}$/.test(tip))
        throw new Error('missing or invalid default-branch commit');
      headSha = tip;
    } catch (error) {
      this.logger.error(
        'Could not verify epic review request for ' + repository + '#' + number + ':',
        (error as Error).message,
      );
      return 'ignored';
    }

    if (this.jobs.noted(commentKey) || this.epicReviewActive(repository, number)) return 'ignored';
    if (isDry(this.config, repository)) return 'dry_run';
    if (
      !(await this.startEpicReview({ ...event, repository: { ...event.repository, default_branch: branch } }, epic, {
        headSha,
        children,
      }))
    )
      return 'ignored';
    this.jobs.note(commentKey, this.now());
    await this.jobs.persist(this.now());
    this.tick().catch((error) => this.logger.error('dispatch failed:', error.message));
    return 'queued';
  }
  private epicReviewRoute(): string | undefined {
    return [...this.config.routes].find(([, entry]) => entry.kind === 'epic_done')?.[0];
  }
  private epicReviewActive(repository: string, number: number): boolean {
    const ticket = ticketKey(repository, number) + ':';
    return this.jobs
      .list(true)
      .some(
        (job) =>
          job.key.startsWith(ticket) &&
          (job.event.type === 'epic.done' || this.config.routes.get(job.label)?.kind === 'epic_done'),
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
      planReview = await prepareReleasePlanReview(this.config, this.forge, repository, epic);
    } catch {
      this.logger.error('Could not verify release-plan review prerequisites');
      return false;
    }
    if (planReview.status === 'blocked') {
      this.logger.error('Themed release plan review withheld: ' + planReview.reason);
      return false;
    }
    if (this.epicReviewActive(repository, epic.number)) return false;
    let children = planReview.status === 'prepared' ? planReview.children : (manual?.children ?? []);
    if (!manual && planReview.status !== 'prepared') {
      try {
        children = (await this.forge.dependencies(repository, epic.number)).map((issue: Json) => ({
          number: issue.number,
          title: String(issue.title || '').slice(0, 200),
        }));
      } catch (error) {
        this.logger.error('could not list the sub-issues of #' + epic.number + ':', error.message);
      }
      if (this.epicReviewActive(repository, epic.number)) return false;
    }
    this.jobs.add({
      key,
      label: route,
      status: 'queued',
      created: this.now(),
      event: {
        type: 'epic.done',
        source: this.forge.kind,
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

  // Is the commit of a CI run no longer the head of its pull request? Unknown (no access, error) counts as not stale.
  async isStale(event: ForgeEvent): Promise<boolean> {
    if (!this.config.forgeAccess) return false;
    try {
      const pr = await this.forge.getPull(event.repository.full_name, event.pull_request!.number);
      // A pull request that closed meanwhile has nothing left to fix or review (Gitea's run event does not say whether it is open).
      if (pr?.state === 'closed' || pr?.merged === true) return true;
      return Boolean(pr?.head?.sha) && pr.head.sha !== event.ci!.commit_sha;
    } catch (error) {
      this.logger.error('could not read the head of #' + event.pull_request!.number + ':', error.message);
      return false;
    }
  }

  // Forgejo sends one event per finished workflow run. All workflows of the commit have to be green: the combined commit
  // status says so (a repository without any workflow file needs no green run, see REVIEW_WITHOUT_CI). Without Forgejo access ForgeHands cannot tell and starts no review.
  async commitGreen(event: ForgeEvent): Promise<boolean> {
    if (!this.config.forgeAccess) {
      this.logger.error(
        'ci success of ' +
          this.issueKey(event) +
          ' ignored: FORGEJO_URL and FORGEJO_TOKEN are needed to check the commit status',
      );
      return false;
    }
    try {
      return Boolean(await this.merger.ciGreen(event.repository.full_name, event.ci!.commit_sha));
    } catch (error) {
      this.logger.error('commit status failed:', error.message);
      return false;
    }
  }

  // Is the commit of a failed CI run pending (a re-run is under way) or green? Then there is nothing to fix. Unknown counts as still red.
  async commitRecovered(event: ForgeEvent): Promise<boolean> {
    if (!this.config.forgeAccess) return false;
    try {
      const status = await this.forge.commitStatus(event.repository.full_name, event.ci!.commit_sha);
      return status?.state === 'pending' || status?.state === 'success';
    } catch (error) {
      this.logger.error('commit status failed:', error.message);
      return false;
    }
  }

  // A failed run whose failed checks name a timeout or a runner error is rerun up to INFRA_RETRY_LIMIT times per commit, then handed to a human once.
  // Null means the failure is not infrastructure (or cannot be told): a fix round starts as before. The status text is never stored or logged.
  async handleCiInfrastructure(event: ForgeEvent): Promise<{ status: string } | null> {
    if (!this.config.forgeAccess || !event.ci) return null;
    const repository = event.repository.full_name;
    const sha = event.ci.commit_sha;
    let statuses;
    try {
      statuses = (await this.forge.commitStatus(repository, sha))?.statuses ?? [];
    } catch (error) {
      this.logger.error('commit status failed:', error.message);
      return null;
    }
    if (!classifyCiStatuses(statuses)) return null;
    const key = repository + '@' + sha;
    const record = this.jobs.infraRetries.get(key) ?? { repository, sha, retries: 0, handed: false, at: this.now() };
    if (record.handed) return { status: 'ci_infra' };
    const store = async (): Promise<void> => {
      this.jobs.infraRetries.set(key, record);
      try {
        await this.jobs.persist(this.now());
      } catch (error) {
        this.logger.error('persist failed:', error.message);
      }
    };
    if (record.retries < INFRA_RETRY_LIMIT && this.forge.rerunRun && event.ci.run_id !== null) {
      let rerun = false;
      try {
        await this.forge.rerunRun(repository, event.ci.run_id);
        rerun = true;
      } catch (error) {
        this.logger.error('could not rerun run ' + event.ci.run_id + ' of ' + repository + ':', error.message);
      }
      if (rerun) {
        record.retries += 1;
        record.at = this.now();
        countInfraFailure('ci');
        await store();
        return { status: 'ci_infra' };
      }
    }
    record.handed = true;
    record.at = this.now();
    await store();
    await this.markForHuman(
      event,
      'ForgeHands: CI failed on the infrastructure (a timeout or a runner error), not on the code, and the reruns are used up. A human has to look at the runner.',
      'infrastructure',
    );
    return { status: 'ci_infra' };
  }

  // The last allowed round has ended. Nothing else looks at a pull request whose round pushed nothing: the next round is what would call the human
  // (enqueueOne), and no event asks for that round. So when the head the round left still has a NOT OK verdict, the human is called now, as that
  // refused start would have done. A head the round pushed is not judged here: its CI and review come next, and a NOT OK on it calls the human then.
  async checkRoundsAfterRun(job: Job): Promise<void> {
    const event = job.event;
    if (
      this.roundKindOf(job) === 'conflict' ||
      !this.config.forgeAccess ||
      !event?.pull_request ||
      this.rounds(event) < this.roundLimit(event)
    )
      return;
    try {
      const repository = event.repository.full_name;
      const pr = await this.forge.getPull(repository, event.pull_request.number);
      if (!pr || pr.state !== 'open' || pr.merged) return;
      const names = (pr.labels || []).map((label: Json) => label.name);
      if ([this.config.approvedLabel, this.config.blockedLabel].some((name) => names.includes(name))) return;
      const verdict = await this.merger.reviewOf(repository, event.pull_request.number, pr.head.sha);
      if (verdict.ok || (verdict.reason !== 'not_ok' && verdict.reason !== 'changes_requested')) return;
      await this.roundsUsedUp(event);
    } catch (error) {
      this.logger.error('could not check the last round of #' + event.pull_request.number + ':', error.message);
    }
  }

  // The rounds are used up: say so on the pull request and mark it for a human. Best effort, a failure is only logged.
  async roundsUsedUp(
    event: ForgeEvent,
    limitName: 'CONFLICT_ROUNDS' | 'MAX_ROUNDS' = 'MAX_ROUNDS',
    onMarked?: () => void,
  ): Promise<void> {
    if (limitName === 'CONFLICT_ROUNDS') {
      const limit = this.config.conflictRounds;
      const reason = limitName + '=' + limit;
      this.logger.error(this.issueKey(event) + ': ' + reason + ' used up, not starting another conflict round');
      await this.markForHuman(
        event,
        'ForgeHands: ' + reason + ' is used up. A human has to resolve the conflict on this pull request now.',
        'rounds_used_up',
        { reason, of: limit },
        onMarked,
      );
      return;
    }
    const limit = this.roundLimit(event);
    this.logger.error(this.issueKey(event) + ': ' + limit + ' rounds used up, not starting another');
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
  ): Promise<void> {
    await handOver(this.handoverDeps(), event, text, { reason, facts, onMarked });
  }

  // A message for the human about the pull request (or, without one, the issue) of this event: kind handover, blocked, conflict or failed.
  tell(kind: string, event: ForgeEvent, facts: Partial<Facts> = {}): void {
    tellHuman(this, kind, event, facts);
  }

  private handoverDeps(): HandoverDeps {
    return {
      config: this.config,
      forge: this.forge,
      notifier: this.notifier,
      logger: this.logger,
      note: (ticket, patch) => this.noteTicket(ticket, patch),
      now: this.now,
    };
  }

  // Once a day, at NOTIFY_DIGEST in TZ (the first pass after that time), one message with what is for the human; none when there is
  // nothing. The date of the last one is kept in the ledger, so a restart neither repeats the day nor skips it. A dry run, or a refused ledger write, keeps it in memory only.
  async sendDigest(now: number): Promise<boolean> {
    const { digest, language } = this.config.notify;
    const timezone = this.config.timezone;
    if (!digest || !this.notifier.wants('digest')) return false;
    const dry = isDry(this.config);
    const { due, date } = digestDue(digest, timezone, now, this.digestDone ?? this.jobs.meta.digest_sent);
    if (!due) return false;
    try {
      const data = collectDigest(
        this.config,
        this.jobs,
        [...this.reminder.waiting.values()],
        this.scheduler.cooldowns,
        now,
        this.operatorInboxWaiting(),
      );
      // A startup refresh is asynchronous. Do not mark an otherwise empty digest as done before the inbox
      // has had a chance to discover work. Bound the delay so a permanently unavailable forge cannot hold it.
      if (
        digestIsEmpty(data) &&
        this.inboxStartedAt !== undefined &&
        now - this.inboxStartedAt < 30 * 60_000 &&
        !this.operatorInbox.initialSnapshotReady()
      )
        return false;
      // The follow-up figure is read from the forge only when a digest goes out: it is shown in a digest and never sends one by itself.
      if (!digestIsEmpty(data)) data.fixes = await collectFixes(this.config, this.jobs, this.forge, now, this.logger);
      const message = digestMessage(language, data, this.config.allowedRepos.size > 1);
      if (message) this.notifier.notify(message);
    } catch (error) {
      this.logger.error('could not build the digest:', error.message);
      return false;
    }
    if (dry) {
      this.digestDone = date;
      return false;
    }
    // The message is out; if the ledger refuses the date, keep it in memory so this process does not send the day's digest twice.
    try {
      await this.jobs.commitMeta('digest_sent', () => date, now);
    } catch (error) {
      this.logger.error('persist failed:', error.message);
      this.digestDone = date;
    }
    return true;
  }

  async start(intervalMs = this.config.pollMs): Promise<void> {
    if (this.scheduler.clearQuotaHolds(this.now())) await this.jobs.persist(this.now());
    this.timer = setInterval(
      () => this.tick().catch((error) => this.logger.error('dispatch failed:', error.message)),
      intervalMs,
    );
    this.timer.unref?.();
    this.workspace.start();
    this.ledgerSync.start();
    this.sweep.start();
    if (this.config.forgeAccess && this.forge.listIssues && !this.inboxTimer) {
      this.inboxStartedAt = this.now();
      void this.refreshOperatorInbox();
      this.inboxTimer = setInterval(() => void this.refreshOperatorInbox(), 60_000);
      this.inboxTimer.unref?.();
    }
    return this.tick();
  }
  stop(): void {
    clearInterval(this.timer);
    clearInterval(this.inboxTimer);
    this.inboxTimer = undefined;
    this.inboxStartedAt = undefined;
    this.workspace.stop();
    this.ledgerSync.stop();
    this.sweep.stop();
  }

  // Every OpenHands call passes here. A write of a dry run (DRY_RUN) is stopped: logged, never sent (the body can hold secrets, so it is not
  // logged), and answered with a stand-in. `repository` says whose dry run applies; without it any dry run does. Reads are real.
  async api(
    method: string,
    path: string,
    body?: unknown,
    repository?: string,
    timeoutMs = this.config.timeoutMs,
    traceparent?: string,
  ): Promise<Response> {
    if (isWrite(method) && isDry(this.config, repository)) {
      this.dry.record('OpenHands', method, path);
      return new Response('{}', { status: 200 });
    }
    const headers: Record<string, string> = {
      'X-Session-API-Key': this.config.apiKey,
      'content-type': 'application/json',
    };
    // The conversation start is the only call that carries the trace of its own start span; no other endpoint or baggage is touched.
    if (traceparent && method === 'POST' && path === '/api/conversations') headers.traceparent = traceparent;
    const response = await this.send(this.config.apiUrl + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    }).catch((error) => {
      metrics.apiError('openhands', null);
      throw error;
    });
    if (!response.ok) metrics.apiError('openhands', response.status);
    return response;
  }

  // Each tick caller gets a fresh pass after earlier gated work settles.
  async tick(): Promise<void> {
    return this.exclusive(async () => {
      this.current = this.pass();
      try {
        await this.current;
      } finally {
        this.current = null;
      }
    });
  }
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.exclusiveTail.then(fn, fn);
    this.exclusiveTail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  applyQueuePriority<T>(fn: () => Promise<T>): Promise<T> {
    // Serialize the observed label update with scheduler work, but never start a pass here.
    return this.exclusive(fn);
  }
  async changeControl(action: ControlAction, scope: ControlScope, reason: string): Promise<void> {
    await this.exclusive(() => applyControl(this.jobs, action, scope, reason, this.now()));
    // Acknowledge the durable write without waiting for upstream work in the next pass.
    if (action === 'resume') this.tick().catch((error) => this.logger.error('dispatch failed:', error.message));
  }

  async changeRuntimeLimits(override: { values: RuntimeLimitValues; minutes: number } | null, reason: string) {
    await this.exclusive(async () => {
      const at = this.now();
      const entry = override
        ? {
            action: 'set' as const,
            at,
            actor: 'CONTROL_TOKEN' as const,
            reason,
            expires_at: at + override.minutes * 60000,
            values: override.values,
          }
        : { action: 'clear' as const, at, actor: 'CONTROL_TOKEN' as const, reason };
      await persistRuntimeLimits(this.jobs, entry);
      this.logger.log?.('Control limits changed', entry);
    });
    this.tick().catch((error) => this.logger.error('dispatch failed:', error.message));
  }

  // Set or clear the limit override. The HTTP caller validates the values; a null override clears and ignores the TTL.
  async changeLimits(overrides: LimitOverrides | null, expiresInMinutes: number, reason: string): Promise<void> {
    await this.exclusive(async () => {
      const at = this.now();
      const entry: LimitRecord = overrides
        ? {
            action: 'set',
            overrides,
            expiresAt: at + expiresInMinutes * 60000,
            changedAt: at,
            actor: 'CONTROL_TOKEN',
            reason,
          }
        : { action: 'clear', changedAt: at, actor: 'CONTROL_TOKEN', reason };
      await writeLimitRecord(this.jobs, entry, at);
      this.logger.log?.('Control limits changed', entry);
    });
    this.tick().catch((error) => this.logger.error('dispatch failed:', error.message));
  }

  async pass(): Promise<void> {
    await this.providerBreaker.advance();
    if (!this.cloneBreakerHydrated) {
      this.cloneBreakerHydrated = true;
      await this.cloneBreaker.hydrate();
    }
    let changed = false;
    const now = this.now();
    const lastLimitOverride = this.jobs.meta.control_limits;
    if (lastLimitOverride?.action === 'set' && lastLimitOverride.expires_at <= now) {
      const expired = {
        action: 'expire' as const,
        at: now,
        actor: lastLimitOverride.actor,
        reason: lastLimitOverride.reason,
      };
      try {
        await persistRuntimeLimits(this.jobs, expired);
        this.logger.log?.('Control limits expired', expired);
      } catch {
        this.logger.error('Control limits expiry could not be saved');
      }
    }
    const limitOverride = this.jobs.meta.limit_override;
    if (limitOverride?.action === 'set' && limitOverride.expiresAt <= now) {
      const expired: LimitRecord = {
        action: 'expire',
        changedAt: now,
        actor: 'CONTROL_TOKEN',
        reason: limitOverride.reason,
      };
      try {
        await writeLimitRecord(this.jobs, expired, now);
        this.logger.log?.('Control limits expired', expired);
      } catch {
        this.logger.error('Control limits expiry could not be saved');
      }
    }
    if (this.config.runHistory) void this.runHistory.prune(now, this.config.runHistoryDays);
    // The disk guard is read first: a hold set here keeps the queued jobs waiting in the loop below.
    await this.workspace.poll();
    for (const job of this.jobs.list('running')) {
      if (
        isReleasePlanAgentJob(job) ? await pollReleasePlanAgent(this, job, now) : await this.runWatcher.poll(job, now)
      )
        changed = true;
    }
    for (const job of this.jobs.list('queued')) {
      if (isReleasePlanAgentJob(job) && !this.config.routes.has(job.label)) {
        Object.assign(job, { status: 'failed', result: 'release_plan_disabled', finished: now });
        changed = true;
      }
    }
    for (const job of this.jobs.list(true).filter((entry) => entry.status === 'waiting' && entry.waiting_for_run)) {
      if (await this.scheduler.releaseDeferred(job, now)) changed = true;
    }
    this.waitKeeper.depReads = 0;
    await this.waitKeeper.reconcileStaleSelfWaits();
    if (await this.waitKeeper.breakWaitCycles()) changed = true;
    if (await this.waitKeeper.refreshLocalPriorityWaits()) changed = true;
    // Each queued job is tried at most once per pass; what to try next is decided by pickNext.
    const tried = new Set<string>();
    let started = 0;
    for (;;) {
      const job = this.scheduler.pickNext(now, tried);
      if (!job) break;
      tried.add(job.id);
      if (await this.startJob(job, now, DISPATCH_LOCK_HELD)) changed = true;
      if (job.started === now) started += 1;
    }
    if (started) this.lastStart = now;
    this.idleReporter.reportIdle(now, started);
    this.idleReporter.checkStall(now);
    await this.idleReporter.checkIdleAlert(now, started);
    if (await this.branchRefresher.refreshMoved(now)) changed = true;
    // Two-key merges on hold (TWO_KEYS_HOLD_MINUTES): the due ones are looked at, the merge comes when the hold has ended.
    if (await this.merger.recheckHolds()) changed = true;
    if (await this.ticketCleanup.archiveOld(now)) changed = true;
    if (await this.ticketCleanup.deleteOld(now)) changed = true;
    if (await this.ticketCleanup.sweepClosed(now)) changed = true;
    if (await this.epicGaps.sweep(now)) changed = true;
    if (await this.reminder.run(now)) changed = true;
    if (await this.sendDigest(now)) changed = true;
    if (await this.revertKeeper.checkRevertRate(now)) changed = true;
    if (await this.revertKeeper.checkReruns(now)) changed = true;
    if (changed) await this.jobs.persist(this.now());
  }

  // A ticket was sent to the planner (an epic label): its original agent pull request is closed (the branch stays), because the slices
  // would build the same thing again, and its queued or waiting jobs other than the planner's go. A worker running on it is left alone.
  // Best effort; without forge access, or without an open pull request, nothing changes.
  async endOriginalPull(event: ForgeEvent, label: string): Promise<void> {
    if (!this.config.forgeAccess) return;
    const repository = event.repository.full_name;
    const number = event.issue.number;
    try {
      const pulls = await this.forge.listPulls(repository, { state: 'open', limit: 50 });
      const pr = (Array.isArray(pulls) ? pulls : []).find(
        (entry) => pullBranch(entry) === agentBranch(number) && entry.state === 'open',
      );
      if (!pr) return;
      if (isDry(this.config, repository)) {
        this.logger.error(
          'DRY RUN: pull request #' + pr.number + ' of #' + number + ' would be closed, the ticket went to ' + label,
        );
        return;
      }
      await this.forge.addComment(
        repository,
        pr.number,
        'ForgeHands: the ticket was sent to the planner to be split; this pull request is closed so that the slices do not build the same thing twice. Its work stays in the branch.',
        'pull',
      );
      await this.forge.closePull(repository, pr.number);
      const base = this.issueKey(event) + ':';
      let removed = 0;
      for (const job of this.jobs
        .list(true)
        .filter((entry) => entry.key.startsWith(base) && !this.config.epicLabels.has(entry.label))) {
        if (job.status === 'running') {
          this.logger.error(job.key + ' is running and is left alone, its ticket went to ' + label);
          continue;
        }
        if (job.status === 'queued' || job.status === 'waiting') {
          this.jobs.remove(job.id);
          removed += 1;
        }
      }
      if (removed) await this.jobs.persist(this.now());
    } catch (error) {
      this.logger.error(
        'could not end the pull request of #' + number + ' after it went to ' + label + ':',
        error.message,
      );
    }
  }

  // The route of a label; a label without one is a mistake in the ledger or the config, and throws. Shared with RunWatcher.
  route(label: string): Route {
    const route = this.config.routes.get(label);
    if (!route) throw new Error('no route for label ' + label);
    return route;
  }

  // One message into a conversation, without a run call (run: false). Throws when OpenHands does not take it (HTTP status in the message) or the call
  // times out; shared by resume (the normal timeout) and the nudge (its own, longer timeout, see nudgeIfNoBranch).
  async sendMessage(job: Job, text: string, timeoutMs?: number): Promise<void> {
    const response = await this.api(
      'POST',
      '/api/conversations/' + encodeURIComponent(job.conversation_id!) + '/events',
      { role: 'user', content: [{ type: 'text', text }], run: false },
      job.event.repository.full_name,
      timeoutMs,
    );
    if (!response.ok) throw new Error('HTTP ' + response.status);
  }

  // Whether a branch exists in the forge. A missing branch is HTTP 404 (false); any other failure throws, so that the caller treats it as unknown.
  async branchExists(repository: string, branch: string): Promise<boolean> {
    try {
      return (await this.forge.branchTip(repository, branch)) !== null;
    } catch (error) {
      if (/HTTP 404\b/.test(error.message)) return false;
      throw error;
    }
  }

  // Reached from other modules and from the tests; the work is done by Nudger (nudge.ts).
  get nudgeInflight(): Nudger['nudgeInflight'] {
    return this.nudger.nudgeInflight;
  }

  // Reached from other modules and from the tests; the work is done by WaitKeeper (wait-keeper.ts).
  releaseFileWaits(...args: Parameters<WaitKeeper['releaseFileWaits']>): ReturnType<WaitKeeper['releaseFileWaits']> {
    return this.waitKeeper.releaseFileWaits(...args);
  }

  // Reached from other modules and from the tests; the work is done by BranchRefresher (branch-refresh.ts).
  get lastUpdate(): BranchRefresher['lastUpdate'] {
    return this.branchRefresher.lastUpdate;
  }
  onMainMoved(...args: Parameters<BranchRefresher['onMainMoved']>): ReturnType<BranchRefresher['onMainMoved']> {
    return this.branchRefresher.onMainMoved(...args);
  }
  refreshPull(...args: Parameters<BranchRefresher['refreshPull']>): ReturnType<BranchRefresher['refreshPull']> {
    return this.branchRefresher.refreshPull(...args);
  }
  checkBranchAfterRun(
    ...args: Parameters<BranchRefresher['checkBranchAfterRun']>
  ): ReturnType<BranchRefresher['checkBranchAfterRun']> {
    return this.branchRefresher.checkBranchAfterRun(...args);
  }

  // Reached from other modules and from the tests; the work is done by DeliveryCheck (delivery.ts).
  checkDelivery(...args: Parameters<DeliveryCheck['checkDelivery']>): ReturnType<DeliveryCheck['checkDelivery']> {
    return this.deliveryCheck.checkDelivery(...args);
  }
  checkVerdict(...args: Parameters<DeliveryCheck['checkVerdict']>): ReturnType<DeliveryCheck['checkVerdict']> {
    return this.deliveryCheck.checkVerdict(...args);
  }

  // Reached from other modules and from the tests; the work is done by TicketCleanup (ticket-cleanup.ts).
  dropQueuedOf(...args: Parameters<TicketCleanup['dropQueuedOf']>): ReturnType<TicketCleanup['dropQueuedOf']> {
    return this.ticketCleanup.dropQueuedOf(...args);
  }
  sweepClosed(...args: Parameters<TicketCleanup['sweepClosed']>): ReturnType<TicketCleanup['sweepClosed']> {
    return this.ticketCleanup.sweepClosed(...args);
  }
  archiveOld(...args: Parameters<TicketCleanup['archiveOld']>): ReturnType<TicketCleanup['archiveOld']> {
    return this.ticketCleanup.archiveOld(...args);
  }
  deleteOld(...args: Parameters<TicketCleanup['deleteOld']>): ReturnType<TicketCleanup['deleteOld']> {
    return this.ticketCleanup.deleteOld(...args);
  }

  // Reached from other modules and from the tests; the work is done by IdleReporter (idle.ts).
  idleCounts(...args: Parameters<IdleReporter['idleCounts']>): ReturnType<IdleReporter['idleCounts']> {
    return this.idleReporter.idleCounts(...args);
  }
  idleState(...args: Parameters<IdleReporter['idleState']>): ReturnType<IdleReporter['idleState']> {
    return this.idleReporter.idleState(...args);
  }

  // Reached from other modules and from the tests; the work is done by RunWatcher (run-watcher.ts).
  poll(...args: Parameters<RunWatcher['poll']>): ReturnType<RunWatcher['poll']> {
    return this.runWatcher.poll(...args);
  }
  escalateFailure(...args: Parameters<RunWatcher['escalateFailure']>): ReturnType<RunWatcher['escalateFailure']> {
    return this.runWatcher.escalateFailure(...args);
  }
  failed(...args: Parameters<RunWatcher['failed']>): ReturnType<RunWatcher['failed']> {
    return this.runWatcher.failed(...args);
  }

  // Reached from Scheduler (scheduler.ts): the origin of a queued job is taken once, so a retry or a recovered job starts a root of its own.
  takeJobOrigin(job: Job): { context: Context | undefined; enqueuedAt: number } | undefined {
    const origin = this.jobOrigins.get(job);
    this.jobOrigins.delete(job);
    return origin;
  }

  // A job added inside a webhook delivery remembers that delivery's trace and the moment it was enqueued. Nothing goes into the ledger.
  private rememberOrigin(job: Job): void {
    const context = this.tracing.current();
    if (context) this.jobOrigins.set(job, { context, enqueuedAt: this.now() });
  }

  // Reached from other modules and from the tests; the work is done by Scheduler (scheduler.ts).
  get cooldowns(): Scheduler['cooldowns'] {
    return this.scheduler.cooldowns;
  }
  orderQueued(...args: Parameters<Scheduler['orderQueued']>): ReturnType<Scheduler['orderQueued']> {
    return this.scheduler.orderQueued(...args);
  }
  holdOf(...args: Parameters<Scheduler['holdOf']>): ReturnType<Scheduler['holdOf']> {
    return this.scheduler.holdOf(...args);
  }
  providerHoldOf(...args: Parameters<Scheduler['providerHoldOf']>): ReturnType<Scheduler['providerHoldOf']> {
    return this.scheduler.providerHoldOf(...args);
  }
  startJob(job: Job, now: number, lock?: typeof DISPATCH_LOCK_HELD): ReturnType<Scheduler['startJob']> {
    const start = async () => {
      if (isReleasePlanAgentJob(job)) return startReleasePlanAgent(this, job, now);
      const route = this.config.routes.get(job.label);
      const secrets = this.config.agentSecrets;
      const hasWorkerToken = Boolean(
        secrets[forgeTraits(this.config).tokenSecret] ||
          (route?.forgejoTokenSecret && secrets[route.forgejoTokenSecret]),
      );
      const capture =
        job.status === 'queued' &&
        !controlBlocks(this.jobs, job) &&
        job.event.type !== 'epic.done' &&
        !this.config.epicLabels.has(job.label) &&
        !job.event.bot &&
        !job.event.same_head_review &&
        !job.event.pull_request &&
        route?.kind === 'issue' &&
        hasWorkerToken &&
        !this.isPlannerLabel(job.label) &&
        !isDry(this.config, job.event.repository.full_name);
      if (capture) await this.deliveryCheck.captureScopeEvidence(job);
      const previous = job.scope_launch;
      let started: boolean;
      try {
        started = await this.scheduler.startJob(job, now);
      } catch (error) {
        this.deliveryCheck.discardScopeEvidence(job);
        throw error;
      }
      if (started && job.scope_launch !== previous) this.deliveryCheck.attachScopeEvidence(job);
      else this.deliveryCheck.discardScopeEvidence(job);
      return started;
    };
    // Tick is already exclusive; outside callers still enter the same lock.
    return lock === DISPATCH_LOCK_HELD ? start() : this.exclusive(start);
  }
}

export function namesOnlyBody(lines: string[], head?: string): boolean {
  const findings = lines.map((line) => line.trim()).filter(Boolean);
  const heading = /^(?:##\s+)?Verdict:\s*NOT OK$/i.test(findings[0] ?? '');
  if (heading) {
    findings.shift();
    const reviewed = /^Reviewed head:\s*([a-f0-9]{40}|[a-f0-9]{64})$/i.exec(findings[0] ?? '');
    if (head && reviewed?.[1] !== head) return false;
    if (reviewed) findings.shift();
    if (findings[0] === 'This review was generated by an AI agent (OpenHands) on behalf of the requester.')
      findings.shift();
  } else if (head) return false;
  return (
    findings.length > 0 &&
    findings.every(
      (line) =>
        /\b(pr|pull request)?\s*(body|description)\b|acceptance evidence/i.test(line) &&
        !/[\w./-]+\.(ts|js|json|md|yml|yaml|sh)\b|`[^`]+`/.test(line),
    )
  );
}
