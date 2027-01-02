import 'reflect-metadata';
import type { Context } from '@opentelemetry/api';
import { inject, injectable } from 'tsyringe';
import { DryLog, isDry, isWrite } from '../dry.ts';
import type { Forge } from '../forge/index.ts';
import { createForge, createTransport } from '../forge/index.ts';
import { metrics } from '../metrics.ts';
import { DailyDigest } from '../notify/daily-digest.ts';
import { noTracing, type Tracing } from '../trace.ts';
import { Admission, type OpenDependencies } from './admission.ts';
import { Approval } from './approval.ts';
import { CiOutcomes } from './ci-outcome.ts';
import { CloneBreakerPort } from './clone-breaker-port.ts';
import { ClosedIssues } from './closed-issues.ts';
import { CommentRestarts, plannerSubIssues } from './comment-restarts.ts';
import { ControlChanges } from './control-changes.ts';
import { DeliveryAudit } from './delivery-audit.ts';
import { DependencyWaits } from './dependency-waits.ts';
import { DispatchLoop } from './dispatch-loop.ts';
import { DISPATCH_LOCK_HELD, DispatchPass } from './dispatch-pass.ts';
import { EpicReviews } from './epic-review.ts';
import { HumanTakeover } from './human-takeover.ts';
import { JobOrigins } from './job-origins.ts';
import { LabelTracking, labelsOfPayload } from './label-tracking.ts';
import { livePorts } from './live-ports.ts';
import { MergedTickets } from './merged-tickets.ts';
import { OperatorTickets } from './operator-tickets.ts';
import { PlannerHistory } from './planner-history.ts';
import { PullEnd } from './pull-end.ts';
import { namesOnlyBody, PushReview } from './push-review.ts';
import { RoundBudget } from './round-budget.ts';
import { SameHeadReviews } from './same-head-review.ts';

export { namesOnlyBody } from './push-review.ts';

import { Notifier, pullUrl } from '../notify/index.ts';
import type { Facts } from '../notify/texts.ts';
import { planHeldHotfix } from '../release/hotfix/preflight.ts';
import { isReleasePlanAgentJob, startReleasePlanAgent } from '../release/plan-agent.ts';
import {
  branchRefresherService,
  clockService,
  deliveryCheckService,
  directConfig,
  documentationDriftService,
  fetchService,
  idleReporterService,
  jobLedger,
  loggerService,
  notifierService,
  nudgerService,
  revertKeeperService,
  runLifecycleService,
  runWatcherService,
  schedulerService,
  securityReviewService,
  stateFilesService,
  ticketCleanupService,
  branchCleanupService,
  tracingService,
  waitKeeperService,
} from '../runtime/tokens.ts';
import type { StateFiles } from '../runtime/files.ts';
import type { AuditOutcome, AuditReasonCode } from '../store/audit.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { Issue } from '../types/forge.ts';
import type {
  BodyEditEvent,
  BranchPushEvent,
  ControlAction,
  ControlScope,
  DirectConfig,
  Fetch,
  ForgeAccess,
  ForgeEvent,
  Job,
  Json,
  Logger,
  NormalizedEvent,
  PushEvent,
  ReleasePushEvent,
  ReleaseAuthorization,
  Route,
  RouteKind,
} from '../types.ts';
import { repositoryOfKey, ticketKey } from '../utils/keys.ts';
import { isBotPull } from './bot.ts';
import { BranchRefresher } from './branch-refresh.ts';
import type { CloneFailureReport, CloneTrialOutcome } from './clone-breaker.ts';
import { CloneBreaker } from './clone-breaker.ts';
import { releaseFlowPort } from './composition.ts';
import { type LimitOverrides, type RuntimeLimitValues } from './control-limits.ts';
import { DecisionWorkflow } from './decision-workflow.ts';
import { DeliveryCheck } from './delivery.ts';
import { EpicGaps } from './epic-gaps.ts';
import { ledgerEpics } from './epic-sweep.ts';
import { HandbackRouter } from './handback.ts';
import {
  type HandOverOptions,
  type HandoverDeps,
  type HandoverTarget,
  handOver,
  tellHuman,
  ticketKeyOf,
} from './handover.ts';
import { IdleReporter } from './idle.ts';
import { InheritDeps } from './inherit-deps.ts';
import { LedgerSync } from './ledger-sync.ts';
import { Merger } from './merge.ts';
import { Nudger } from './nudge.ts';
import { createOpenHandsApi, createOpenHandsBackend, type OpenHandsApi } from './openhands.ts';
import type { OperatorEntry } from './operator.ts';
import { OperatorInbox } from './operator-inbox.ts';
import { OperatorInboxRefresh } from './operator-inbox-refresh.ts';
import { TicketPreflight } from './preflight.ts';
import { ProviderBlocks } from './provider-blocks.ts';
import { ProviderBreaker } from './provider-breaker.ts';
import { RecurringFindings } from './recurring.ts';
import { enqueueRelease, enqueueReleasePlanAgent, type ReleaseFlowHost, stageHeldHotfix } from './release-flow.ts';
import { Reminder } from './remind.ts';
import { RevertKeeper } from './revert-keeper.ts';
import { ReviewIntake } from './review-intake.ts';
import { ReviewSweep } from './review-sweep.ts';
import { RunHistory } from './run-history.ts';
import { RunLifecycle } from './run-lifecycle.ts';
import { RunWatcher } from './run-watcher.ts';
import { ScopeRouting } from './scope-routing.ts';
import { Scheduler } from './scheduler.ts';
import { SecurityReview } from './security-review.ts';
import { BranchCleanup } from './branch-cleanup.ts';
import { TicketCleanup } from './ticket-cleanup.ts';
import { WaitKeeper } from './wait-keeper.ts';
import { Workspace } from './workspace.ts';

export { conversationCost, tokenUsage } from './run-states.ts';

/**
 * Starts OpenHands conversations for queued issues and keeps the load inside the configured limits. The clusters it owns live in their own
 * modules (see the fields below); this class wires them together and keeps the delegates the callers use.
 */
// Autowired by the composition root (src/runtime/services.ts). The constructor stays callable with `new` for tests and tools.
@injectable()
export class Dispatcher {
  config: DirectConfig;
  jobs: JobLedger;
  send: Fetch;
  logger: Logger;
  now: () => number;
  private exclusiveTail: Promise<void> = Promise.resolve();
  merger: Merger;
  forge: Forge;
  transport: ReturnType<typeof createTransport>;
  dry: DryLog;
  private readonly openhands: OpenHandsApi;
  // The execution port: orchestration reaches the agent backend through it, and the OpenHands adapter is the only one today.
  readonly backend: ReturnType<typeof createOpenHandsBackend>;
  reminder: Reminder;
  notifier: Notifier;
  /** The trace wrapper the webhook and dispatch spans go through; off unless an OTLP endpoint is configured. */
  readonly tracing: Tracing;
  /** The workspace cleanup and the disk guard (WORKSPACE_CLEANUP_DIR); off unless that is set. */
  workspace: Workspace;
  /** Closes the tickets the forge has closed (LEDGER_SYNC_HOURS); off unless that is set. */
  ledgerSync: LedgerSync;
  /** The ticket pre-flight (TICKET_PREFLIGHT): a worker's ticket that breaks a rule starts no run. See src/agent/preflight.ts. */
  preflight: TicketPreflight;
  /** Hand-backs: a worker run that hands its ticket back by a comment is run again, escalated or sent to the planner. See src/agent/handback.ts. */
  handback: HandbackRouter;
  /** The decision inbox (DECISION_INBOX=1): typed hand-back decisions and their answers. See ./decision-workflow.ts. */
  readonly decisions: DecisionWorkflow;
  /** Copies verified local blockers to newly created planner sub-issues. */
  inheritDeps: InheritDeps;
  /** The epic review found the epic open (EPIC_GAP_REPLAN): the planner again, then the human. See src/agent/epic-gaps.ts. */
  epicGaps: EpicGaps;
  /** The reconciler of REVIEW_SWEEP_MINUTES: starts the review of a head that has none in the ledger. */
  sweep: ReviewSweep;
  /** RECURRING_REASON_MIN: counts the NOT OK points of the changes rounds and files a check ticket for a recurring one. See src/agent/recurring.ts. */
  recurring: RecurringFindings;
  /** The digest of this local date is done in memory only: in a dry run (the ledger is not written), or after the ledger refused the date. */
  readonly digest: DailyDigest;
  /** The admission of one event under one route (see ./admission.ts). */
  readonly admission: Admission;
  /** The review intake: verdicts on pull requests, changes rounds and escalations (see ./review-intake.ts). */
  readonly reviews: ReviewIntake;
  /** The reviews that start from a commit on a branch (see ./push-review.ts). */
  private readonly pushReview: PushReview;
  /** A human's comment restarts a run, or answers a planner (see ./comment-restarts.ts). */
  private readonly commentRestarts: CommentRestarts;
  /** The review of an epic once its sub-issues are closed (see ./epic-review.ts). */
  private readonly epicReviews: EpicReviews;
  /** The release flow's view of the dispatcher (see releaseFlowPort in ./composition.ts). */
  private readonly releaseHost: ReleaseFlowHost;
  /** Round budgets and route choice (see ./round-budget.ts). */
  private readonly roundBudget: RoundBudget;
  /** What a CI outcome does to its ticket (see ./ci-outcome.ts). */
  private readonly ciOutcomes: CiOutcomes;
  /** The operator's pause, drain, resume and limit writes (see ./control-changes.ts). */
  private readonly controlChanges: ControlChanges;
  /** What an issue closing starts (see ./closed-issues.ts). */
  private readonly closedIssues: ClosedIssues;
  /** Which label a ticket's next run starts with (see ./planner-history.ts). */
  private readonly plannerHistory: PlannerHistory;
  /** Operator tickets: no run starts on them, and the human is told once (see ./operator-tickets.ts). */
  private readonly operatorTickets: OperatorTickets;
  /** The clone breaker's writes, one at a time (see ./clone-breaker-port.ts). */
  private readonly cloneBreakerPort: CloneBreakerPort;
  /** The audit of each delivery's decision, best effort (see ./delivery-audit.ts). */
  private readonly deliveryAudit: DeliveryAudit;
  /** The trace context and enqueue time of each job, taken by its first admitted start (see ./job-origins.ts). */
  private readonly jobOrigins: JobOrigins;
  /** The reviewer's approval of a pull request (see ./approval.ts). */
  private readonly approval: Approval;
  /** The open dependencies and the operator waits of a ticket (see ./dependency-waits.ts). */
  private readonly dependencyWaits: DependencyWaits;
  /** The human's own actions on a pull request start its rounds again (see ./human-takeover.ts). */
  private readonly humanTakeover: HumanTakeover;
  /** A ticket sent to the planner: its agent pull request is closed (see ./pull-end.ts). */
  private readonly pullEnd: PullEnd;
  /** The labels seen on each issue and pull request (see ./label-tracking.ts). */
  private readonly labelTracking: LabelTracking;
  /** The same-commit review of another reviewer route and the identity checks behind it (see ./same-head-review.ts). */
  private readonly sameHeadReviews: SameHeadReviews;
  /** The timers of the loop and its tick (see ./dispatch-loop.ts). */
  private readonly loop: DispatchLoop;
  /** Pending scope requests become one approval run each, reconciled in the pass (see ./scope-routing.ts). */
  private readonly scopeRouting: ScopeRouting;
  /** One pass of the dispatch loop (see ./dispatch-pass.ts). */
  private readonly dispatchPass: DispatchPass;
  /** The tickets of merged pull requests are closed after a push to the default branch (see ./merged-tickets.ts). */
  private readonly mergedTickets: MergedTickets;
  /** When a job last started (a start of this process counts from its start): the stall alert measures the quiet time from it. */
  lastStart: number;
  /** The shared clone breaker: one sandbox outage holds every new start until one successful trial. Hydrated once in the first pass. */
  cloneBreaker: CloneBreaker;
  readonly providerBreaker: ProviderBreaker;
  readonly providerBlocks: ProviderBlocks;
  cloneBreakerHydrated = false;

  // All built by the container (src/runtime/dispatcher.ts) and injected below.
  nudger: Nudger;
  waitKeeper: WaitKeeper;
  revertKeeper: RevertKeeper;
  branchRefresher: BranchRefresher;
  securityReview: SecurityReview;
  reportDocumentationDrift: (event: ForgeEvent, pins?: Job['checks']) => Promise<void>;
  deliveryCheck: DeliveryCheck;
  ticketCleanup: TicketCleanup;
  branchCleanup: BranchCleanup;
  idleReporter: IdleReporter;
  readonly runHistory: RunHistory;
  private readonly operatorInbox: OperatorInbox;
  /** Reads the inbox from the forge on its schedule (see ./operator-inbox-refresh.ts). */
  private readonly operatorInboxRefresh: OperatorInboxRefresh;
  runWatcher: RunWatcher;
  /** The port the pass observes a running job through (see ./run-lifecycle.ts). */
  readonly runLifecycle: RunLifecycle;
  scheduler: Scheduler;
  constructor(
    @inject(directConfig) config: DirectConfig,
    @inject(jobLedger) jobs: JobLedger,
    @inject(fetchService) send: Fetch,
    @inject(loggerService) logger: Logger,
    @inject(clockService) now: () => number,
    // Built by the container with their ports (src/runtime/dispatcher.ts); the dispatcher only holds them.
    @inject(deliveryCheckService) deliveryCheck: DeliveryCheck,
    @inject(runWatcherService) runWatcher: RunWatcher,
    @inject(runLifecycleService) runLifecycle: RunLifecycle,
    @inject(schedulerService) scheduler: Scheduler,
    @inject(nudgerService) nudger: Nudger,
    @inject(waitKeeperService) waitKeeper: WaitKeeper,
    @inject(securityReviewService) securityReview: SecurityReview,
    @inject(ticketCleanupService) ticketCleanup: TicketCleanup,
    @inject(branchCleanupService) branchCleanup: BranchCleanup,
    @inject(revertKeeperService) revertKeeper: RevertKeeper,
    @inject(branchRefresherService) branchRefresher: BranchRefresher,
    @inject(idleReporterService) idleReporter: IdleReporter,
    @inject(documentationDriftService) reportDocumentationDrift: (
      event: ForgeEvent,
      pins?: Job['checks'],
    ) => Promise<void>,
    @inject(stateFilesService) files: StateFiles,
    @inject(notifierService, { isOptional: true }) notifier?: Notifier,
    @inject(tracingService, { isOptional: true }) tracing: Tracing = noTracing,
  ) {
    this.revertKeeper = revertKeeper;
    this.branchRefresher = branchRefresher;
    this.idleReporter = idleReporter;
    this.reportDocumentationDrift = reportDocumentationDrift;
    this.nudger = nudger;
    this.waitKeeper = waitKeeper;
    this.securityReview = securityReview;
    this.ticketCleanup = ticketCleanup;
    this.branchCleanup = branchCleanup;
    this.deliveryCheck = deliveryCheck;
    this.runWatcher = runWatcher;
    this.runLifecycle = runLifecycle;
    this.scheduler = scheduler;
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
      files,
    });
    this.cloneBreaker = new CloneBreaker(jobs, now, logger);
    this.providerBreaker = new ProviderBreaker(jobs, now, logger);
    this.providerBreaker.onTransition((from, to, tier) =>
      metrics.inc('forgehands_provider_breaker_transitions_total', { from, to, tier }),
    );
    this.lastStart = now();
    this.dry = new DryLog(logger);
    this.openhands = createOpenHandsApi(() => ({ config: this.config, send: this.send, dry: this.dry }));
    // Through the public api method, so every call still passes the same method (and anything that wraps it) as before the port.
    this.backend = createOpenHandsBackend((method, path, body, repository, timeoutMs, traceparent) =>
      this.api(method, path, body, repository, timeoutMs, traceparent),
    );
    this.transport = createTransport(config, send, this.dry);
    this.forge = createForge(config, (repository, method, path, body, maxBytes, readPaging) =>
      this.forgejoCall({ repository: { full_name: repository } }, method, path, body, maxBytes, readPaging),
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
    // Merge decisions and verified reverts go to the ledger through the safe writer: a failed audit write never changes a merge.
    this.merger.audit = (input) => this.deliveryAudit.record(input);
    this.revertKeeper.audit = (input) => this.deliveryAudit.record(input);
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
    this.admission = new Admission({
      config: () => this.config,
      jobs: () => this.jobs,
      forge: () => this.forge,
      now: () => this.now(),
      logger: () => this.logger,
      issueKey: (event) => this.issueKey(event),
      auditDelivery: (event, type, outcome, reasonCode, routeLabel) =>
        this.auditDelivery(event, type, outcome, reasonCode, routeLabel),
      pickLabel: (event) => this.pickLabel(event),
      humanTookOver: (event) => this.humanTookOver(event),
      holdsCiOutcome: (job, event) => this.holdsCiOutcome(job, event),
      isStale: (event) => this.isStale(event),
      commitGreen: (event) => this.commitGreen(event),
      commitRecovered: (event) => this.commitRecovered(event),
      handleCiInfrastructure: (event) => this.handleCiInfrastructure(event),
      usedFor: (event, kind) => this.usedFor(event, kind),
      limitFor: (event, kind) => this.limitFor(event, kind),
      roundsUsedUp: (event, limitName, onMarked) => this.roundsUsedUp(event, limitName, onMarked),
      preflightRejects: (event, label) => this.preflight.rejects(event, label),
      isPlannerLabel: (label) => this.isPlannerLabel(label),
      openDependencies: (event, number) => this.openDependencies(event, number),
      endOriginalPull: (event, label) => this.endOriginalPull(event, label),
      rememberOrigin: (job) => this.rememberOrigin(job),
      sameHeadReviewEligible: (event) => this.sameHeadReviewEligible(event),
      startSecurityReview: (event) => this.securityReview.startSecurityReview(event),
      reportDocumentationDrift: (event, pins) => this.reportDocumentationDrift(event, pins),
      clearApproval: (event) => this.merger.clearApproval(event),
      tick: () => this.tick(),
      onOperatorTicket: (event) => this.onOperatorTicket(event),
      onMainFailure: (event) => this.revertKeeper.onMainFailure(event),
      isHumanReviewAction: (event) => this.reviews.isHumanReviewAction(event),
      startChangesRound: (event) => this.startChangesRound(event),
      reportMerge: (repository, number, outcome, sha) => this.merger.report(repository, number, outcome, sha),
    });
    // The ports read the dispatcher at call time (livePorts, ./live-ports.ts), so a member replaced later is seen (see ./composition.ts).
    const d: Dispatcher = this;
    this.commentRestarts = new CommentRestarts(
      livePorts(d, ['config', 'forge', 'jobs', 'logger', 'now'], {
        issueKey: (event) => d.issueKey(event),
        enqueueOne: (event) => d.enqueueOne(event),
        isPlannerLabel: (label) => d.isPlannerLabel(label),
        tell: (kind, event, facts) => d.tell(kind, event, facts),
        handoverDeps: () => d.handoverDeps(),
      }),
    );
    this.epicReviews = new EpicReviews(
      livePorts(d, ['config', 'forge', 'jobs', 'logger', 'now'], {
        issueKey: (event) => d.issueKey(event),
        isEpic: (repository, issue) => d.isEpic(repository, issue),
        tick: () => d.tick(),
      }),
    );
    this.releaseHost = releaseFlowPort(this);
    this.roundBudget = new RoundBudget(
      livePorts(d, ['config', 'jobs', 'scheduler', 'providerBreaker'], {
        issueKey: (event) => d.issueKey(event),
        route: (label) => d.route(label),
      }),
    );
    this.ciOutcomes = new CiOutcomes(
      livePorts(d, ['config', 'forge', 'jobs', 'logger', 'now', 'merger', 'notifier', 'runLifecycle'], {
        issueKey: (event) => d.issueKey(event),
        noteTicket: (ticket, patch) => d.noteTicket(ticket, patch),
        roundLimit: (event) => d.roundLimit(event),
        handoverDeps: () => d.handoverDeps(),
      }),
    );
    this.controlChanges = new ControlChanges(
      livePorts(d, ['jobs', 'logger', 'now'], {
        exclusive: (fn) => d.exclusive(fn),
        tick: () => d.tick(),
      }),
    );
    this.closedIssues = new ClosedIssues(
      livePorts(d, ['config', 'forge', 'jobs', 'logger', 'now', 'ticketCleanup', 'waitKeeper'], {
        noteTicket: (ticket, patch) => d.noteTicket(ticket, patch),
        isEpic: (repository, issue) => d.isEpic(repository, issue),
        openDependencies: (event, number) => d.openDependencies(event, number),
        startEpicReview: (event, epic) => d.startEpicReview(event, epic),
        tick: () => d.tick(),
      }),
    );
    this.plannerHistory = new PlannerHistory(
      livePorts(d, ['config', 'jobs'], {
        issueKey: (event) => d.issueKey(event),
        isPlannerLabel: (label) => d.isPlannerLabel(label),
      }),
    );
    this.operatorTickets = new OperatorTickets(livePorts(d, ['config', 'jobs', 'logger', 'notifier', 'now'], {}));
    this.cloneBreakerPort = new CloneBreakerPort(livePorts(d, ['config', 'cloneBreaker', 'notifier', 'logger'], {}));
    this.deliveryAudit = new DeliveryAudit(livePorts(d, ['jobs', 'logger', 'now'], {}));
    this.jobOrigins = new JobOrigins(livePorts(d, ['tracing', 'now'], {}));
    this.approval = new Approval(livePorts(d, ['config', 'forge', 'jobs', 'logger', 'merger'], {}));
    this.dependencyWaits = new DependencyWaits(
      livePorts(d, ['config', 'forge', 'jobs', 'logger', 'now', 'ticketCleanup', 'operatorTickets'], {}),
    );
    this.humanTakeover = new HumanTakeover(
      livePorts(d, ['config', 'forge', 'jobs', 'logger', 'now'], {
        issueKey: (event) => d.issueKey(event),
      }),
    );
    this.pullEnd = new PullEnd(
      livePorts(d, ['config', 'forge', 'jobs', 'logger', 'now'], {
        issueKey: (event) => d.issueKey(event),
      }),
    );
    this.sameHeadReviews = new SameHeadReviews(
      livePorts(d, ['config', 'forge', 'send', 'dry', 'logger'], {
        enqueueOne: (event) => d.enqueueOne(event),
      }),
    );
    this.labelTracking = new LabelTracking(
      livePorts(d, ['config', 'jobs', 'logger', 'now'], {
        issueKey: (event) => d.issueKey(event),
      }),
    );
    this.scopeRouting = new ScopeRouting(
      livePorts(d, ['config', 'forge', 'jobs', 'logger', 'now'], {
        isPlannerLabel: (label) => d.isPlannerLabel(label),
        markForHuman: (event, text, reason) => d.markForHuman(event, text, reason),
      }),
    );
    this.loop = new DispatchLoop(
      livePorts(d, ['config', 'forge', 'jobs', 'logger', 'now', 'workspace', 'ledgerSync', 'sweep', 'scheduler'], {
        exclusive: (fn) => d.exclusive(fn),
        pass: () => d.pass(),
        refreshOperatorInbox: () => d.refreshOperatorInbox(),
      }),
    );
    this.dispatchPass = new DispatchPass(
      livePorts(
        d,
        [
          'config',
          'forge',
          'jobs',
          'logger',
          'now',
          'providerBreaker',
          'cloneBreaker',
          'runHistory',
          'workspace',
          'runLifecycle',
          'waitKeeper',
          'scheduler',
          'idleReporter',
          'branchRefresher',
          'merger',
          'ticketCleanup',
          'branchCleanup',
          'epicGaps',
          'providerBlocks',
          'reminder',
          'revertKeeper',
          'decisions',
          'scopeRouting',
        ],
        {
          get cloneBreakerHydrated() {
            return d.cloneBreakerHydrated;
          },
          set cloneBreakerHydrated(value: boolean) {
            d.cloneBreakerHydrated = value;
          },
          markStarted: (now) => {
            d.lastStart = now;
          },
          startJob: (job, now, lock) => d.startJob(job, now, lock),
          sendDigest: (now) => d.sendDigest(now),
        },
      ),
    );
    this.providerBlocks = new ProviderBlocks(
      livePorts(d, ['config', 'forge', 'jobs', 'logger', 'now'], {
        breaker: d.providerBreaker,
        handOverTarget: (target, text, options) => d.handOverTarget(target, text, options),
        markForHuman: (event, text, reason) => d.markForHuman(event, text, reason),
      }),
    );
    this.mergedTickets = new MergedTickets(
      livePorts(d, ['config', 'forge', 'jobs', 'logger', 'now', 'waitKeeper', 'revertKeeper', 'ticketCleanup'], {
        noteTicket: (ticket, patch) => d.noteTicket(ticket, patch),
      }),
    );
    this.operatorInboxRefresh = new OperatorInboxRefresh(
      livePorts(d, ['config', 'forge', 'logger', 'now'], {
        get inbox() {
          return d.operatorInbox;
        },
        forgeLoginForToken: (token, options) => d.forgeLoginForToken(token, options),
      }),
    );
    this.pushReview = new PushReview(
      livePorts(d, ['config', 'forge', 'jobs', 'logger', 'merger', 'sweep'], {
        enqueue: (event) => d.enqueue(event),
      }),
    );
    this.reviews = new ReviewIntake({
      config: () => this.config,
      jobs: () => this.jobs,
      forge: () => this.forge,
      now: () => this.now(),
      logger: () => this.logger,
      merger: () => this.merger,
      recurring: () => this.recurring,
      issueKey: (event) => this.issueKey(event),
      markForHuman: (event, text, reason, facts, onMarked) => this.markForHuman(event, text, reason, facts, onMarked),
      enqueueOne: (event, options) => this.enqueueOne(event, options),
      approve: (event) => this.approve(event),
    });
    this.digest = new DailyDigest({
      config: () => this.config,
      jobs: () => this.jobs,
      forge: () => this.forge,
      logger: () => this.logger,
      notifier: () => this.notifier,
      waiting: () => [...this.reminder.waiting.values()],
      cooldowns: () => this.scheduler.cooldowns,
      inbox: () => this.operatorInboxWaiting(),
      inboxStillStarting: (now) =>
        this.loop.inboxStartedAt() !== undefined &&
        now - this.loop.inboxStartedAt()! < 30 * 60_000 &&
        !this.operatorInbox.initialSnapshotReady(),
    });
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
        block: (event, text, why, label) => this.markForHuman(event, text, why, {}, undefined, label),
        rounds: (event) => this.rounds(event),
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
    this.decisions = new DecisionWorkflow({ config, forge: this.forge, jobs, logger, now });
    this.handback = new HandbackRouter({
      config,
      jobs,
      forge: this.forge,
      logger,
      now,
      decisions: this.decisions,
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
  noteTicket(ticket: string, patch: Parameters<JobLedger['noteTicket']>[1]): void {
    if (isDry(this.config, repositoryOfKey(ticket))) return; // nothing really happened in a dry run
    if (this.jobs.noteTicket(ticket, patch))
      this.jobs.persist(this.now()).catch((error) => this.logger.error('persist failed:', error.message));
  }

  // The ledger key of the work on an issue; a dependency bot's pull request has no issue and is kept per pull request ("repo!pr<n>").
  issueKey(event: ForgeEvent): string {
    return ticketKeyOf(event);
  }

  roundLimit(event: ForgeEvent): number {
    return this.roundBudget.roundLimit(event);
  }

  limitFor(event: ForgeEvent, kind: RouteKind | undefined): number {
    return this.roundBudget.limitFor(event, kind);
  }

  usedFor(event: ForgeEvent, kind: RouteKind | undefined): number {
    return this.roundBudget.usedFor(event, kind);
  }

  parallelReview(job: Job, event: ForgeEvent): boolean {
    return this.roundBudget.parallelReview(job, event);
  }

  rounds(event: ForgeEvent): number {
    return this.roundBudget.rounds(event);
  }

  conflictRoundsOf(event: ForgeEvent): number {
    return this.roundBudget.conflictRoundsOf(event);
  }

  roundKindOf(job: Job): RouteKind | undefined {
    return this.roundBudget.roundKindOf(job);
  }

  countsAsRound(job: Job): boolean {
    return this.roundBudget.countsAsRound(job);
  }

  escalationTarget(job: Job): Route | undefined {
    return this.roundBudget.escalationTarget(job);
  }

  tierOf(job: Job): string | undefined {
    return this.roundBudget.tierOf(job);
  }

  holdsCiOutcome(job: Job, event: ForgeEvent): boolean {
    return this.roundBudget.holdsCiOutcome(job, event);
  }

  effectiveRoute(job: Job, now: number): { route: Route; fellBack?: string; providerFallback?: boolean } {
    return this.roundBudget.effectiveRoute(job, now);
  }

  static labelsOf(payload: Json, allowedRepos: Set<string>): { key: string; labels: string[] } | null {
    return labelsOfPayload(payload, allowedRepos);
  }

  // The label tracking lives in LabelTracking (./label-tracking.ts); these keep the names the webhook path calls.
  labelsBefore(payload: Json, allowedRepos: Set<string>): string[] | null {
    return this.labelTracking.labelsBefore(payload, allowedRepos);
  }

  recordLabels(payload: Json, allowedRepos: Set<string>): void {
    this.labelTracking.recordLabels(payload, allowedRepos);
  }

  pickLabel(event: ForgeEvent): string | undefined {
    return this.labelTracking.pickLabel(event);
  }

  // The human's action on a pull request starts its rounds again (see HumanTakeover, ./human-takeover.ts).
  humanTookOver(event: ForgeEvent): Promise<void> {
    return this.humanTakeover.humanTookOver(event);
  }

  /** Internal handoff for a trusted release-evidence adapter. This is not a webhook route and does not start a worker. */
  stageHeldHotfix(
    input: Pick<Parameters<typeof planHeldHotfix>[0], 'repository' | 'issue' | 'commentId' | 'evidence'>,
    label: string,
  ) {
    return stageHeldHotfix(this.releaseHost, input, label);
  }

  // Only the authenticated webhook boundary may call this entry. Admission does not start a conversation.
  enqueueRelease(event: ForgeEvent, evidence: ReleaseAuthorization, recordDenial?: () => Promise<void>) {
    return enqueueRelease(this.releaseHost, event, evidence, recordDenial);
  }

  enqueueReleasePlanAgent(repository: string, issue: number) {
    return enqueueReleasePlanAgent(this.releaseHost, repository, issue);
  }

  // A green commit starts every review route (on: ci_success), once per commit each: a second reviewer is a second route. The event names
  // the first one; the others are the same event under their own label.
  async enqueue(input: ForgeEvent, { wake = true } = {}): Promise<{ status: string }> {
    return this.admission.enqueue(input, { wake });
  }

  onBodyEdit(event: BodyEditEvent): Promise<string> {
    return this.pushReview.onBodyEdit(event);
  }

  // REVIEW_WITHOUT_CI: see PushReview (./push-review.ts).
  onBranchPush(event: BranchPushEvent): Promise<string> {
    return this.pushReview.onBranchPush(event);
  }

  // A native review (VERDICT_SOURCE review or both) arrived. An approval asks the merger to look at the reviews of the head commit; the merger
  // decides, so the event itself is only a trigger. A rejection starts the next round, once the reviews of the head commit say so too: a
  // review of somebody who may not request changes (a stranger, an outdated commit) starts nothing.
  // The review entries live in ./review-intake.ts; these keep the names the webhook path and the server call.
  onReview(event: ForgeEvent, approved: boolean): Promise<string> {
    return this.reviews.onReview(event, approved);
  }

  onHumanReview(event: ForgeEvent): Promise<string> {
    return this.reviews.onHumanReview(event);
  }

  startChangesRound(event: ForgeEvent): Promise<string> {
    return this.reviews.startChangesRound(event);
  }

  /** The control API's answer to a decision (POST /api/decisions/resolve): the same service as a HUMAN_LOGIN comment, with its own actor. */
  resolveDecision(
    input: Parameters<DecisionWorkflow['resolve']>[0],
    actor: Parameters<DecisionWorkflow['resolve']>[1],
  ) {
    return this.decisions.resolve(input, actor);
  }

  // A typed decision of the issue is answered first; with no typed decision the comment goes to the legacy restart, as before.
  async onComment(event: ForgeEvent): Promise<string> {
    const decided = await this.decisions.onNativeComment(event);
    if (decided) return decided;
    return this.commentRestarts.onComment(event);
  }

  // A planner label: SPLIT_LABEL or an EPIC_LABEL with a route of kind issue (the planner's run). ai:close has no route, so it is none.
  isPlannerLabel(label: string): boolean {
    return (
      this.config.routes.get(label)?.kind === 'issue' &&
      (label === this.config.splitLabel || this.config.epicLabels.has(label))
    );
  }

  // The planner answers are read in ./comment-restarts.ts; the pure helper stays reachable through this name.
  plannerCreated(planner: Job, dependencies: Json[]): Json[] {
    return plannerSubIssues(planner, dependencies);
  }

  // The login of a token, read from the forge (see SameHeadReviews, ./same-head-review.ts).
  forgeLoginForToken(
    token: string | undefined,
    options: { fresh?: boolean; logFailure?: boolean } = {},
  ): Promise<string | undefined> {
    return this.sameHeadReviews.forgeLoginForToken(token, options);
  }

  enqueueSameHeadReview(job: Job, commentId: number): Promise<boolean> {
    return this.sameHeadReviews.enqueueSameHeadReview(job, commentId);
  }

  sameHeadReviewEligible(event: ForgeEvent): Promise<boolean> {
    return this.sameHeadReviews.sameHeadReviewEligible(event);
  }

  // Best effort: an audit write never changes whether a run starts (see DeliveryAudit, ./delivery-audit.ts).
  auditDelivery(
    event: ForgeEvent,
    type: 'issue' | 'route',
    outcome: AuditOutcome,
    reasonCode: AuditReasonCode,
    routeLabel?: string,
  ): void {
    this.deliveryAudit.auditDelivery(event, type, outcome, reasonCode, routeLabel);
  }

  async enqueueOne(event: ForgeEvent, { wake = true } = {}): Promise<{ status: string }> {
    return this.admission.enqueueOne(event, { wake });
  }

  // Operator tickets live in OperatorTickets (./operator-tickets.ts); these keep the names the webhook path and the waits call.
  onOperatorTicket(event: ForgeEvent): Promise<{ status: string }> {
    return this.operatorTickets.onOperatorTicket(event);
  }

  noteOperator(repository: string, number: number, title: string): boolean {
    return this.operatorTickets.noteOperator(repository, number, title);
  }

  tellOperator(repository: string, number: number, title: string, link: string | null): void {
    this.operatorTickets.tellOperator(repository, number, title, link);
  }

  // The clone breaker's writes live in CloneBreakerPort (./clone-breaker-port.ts); these keep the names the sandbox and the runs call.
  reportCloneFailure(report: CloneFailureReport, repository: string): Promise<boolean> {
    return this.cloneBreakerPort.reportCloneFailure(report, repository);
  }

  admitCloneTrial(owner: string): Promise<boolean> {
    return this.cloneBreakerPort.admitCloneTrial(owner);
  }

  confirmCloneTrial(owner: string, conversation: string): Promise<boolean> {
    return this.cloneBreakerPort.confirmCloneTrial(owner, conversation);
  }

  abandonCloneTrial(owner: string): Promise<boolean> {
    return this.cloneBreakerPort.abandonCloneTrial(owner);
  }

  settleCloneTrial(conversation: string, outcome: CloneTrialOutcome): Promise<boolean> {
    return this.cloneBreakerPort.settleCloneTrial(conversation, outcome);
  }

  recoverOrphanConflict(repository: string, pr: Json) {
    return this.exclusive(() => this.branchRefresher.recoverOrphanConflict(repository, pr));
  }

  operatorInboxWaiting() {
    return this.operatorInbox.snapshot();
  }

  // The inbox scan runs on its own schedule; see OperatorInboxRefresh (./operator-inbox-refresh.ts).
  refreshOperatorInbox(): Promise<void> {
    return this.operatorInboxRefresh.refresh();
  }

  // The operator tickets for /status (waiting_for_human): see DependencyWaits (./dependency-waits.ts).
  operatorWaiting(): OperatorEntry[] {
    return this.dependencyWaits.operatorWaiting();
  }

  operatorDependencies(repository: string, number: number): Promise<Issue[]> {
    return this.dependencyWaits.operatorDependencies(repository, number);
  }

  // A worker made an operator ticket for what it needs: the ticket waits for it (see DependencyWaits, ./dependency-waits.ts).
  waitForOperator(job: Job, prerequisites: Issue[]): Promise<void> {
    return this.dependencyWaits.waitForOperator(job, prerequisites);
  }

  // The wire of the dispatcher's forge: every call it makes passes here (and below that, through the dry run gate of the transport).
  forgejoCall(
    event: { repository: { full_name: string } },
    method: string,
    path: string,
    body?: unknown,
    maxBytes?: number,
    readPaging?: (paging: { total: string | null; next: boolean }) => void,
  ): Promise<Json> {
    return this.transport(event.repository.full_name, method, path, body, maxBytes, readPaging);
  }

  // The reviewer approved the pull request: the merge check decides (see Approval, ./approval.ts).
  approve(event: ForgeEvent): Promise<string> {
    return this.approval.approve(event);
  }

  // The open issues the given issue depends on (see DependencyWaits, ./dependency-waits.ts).
  openDependencies(event: NormalizedEvent, number: number): Promise<OpenDependencies> {
    return this.dependencyWaits.openDependencies(event, number);
  }

  // An epic: an issue with an epic label, or one the ledger knows as an epic (it had a run of an epic label or of the epic review, see epic-sweep.ts).
  // An epic that carries another label (ai:changes after an earlier review) is an epic all the same.
  isEpic(repository: string, issue: Json): boolean {
    if ((issue.labels || []).some((label: Json) => this.config.epicLabels.has(label.name))) return true;
    return ledgerEpics(this.config, this.jobs, repository).numbers.has(issue.number);
  }

  // The closed-issue step lives in ClosedIssues (./closed-issues.ts).
  onClosed(event: ForgeEvent): Promise<string> {
    return this.closedIssues.onClosed(event);
  }

  // A merged pull request's ticket is closed by the push that merged it; see MergedTickets (./merged-tickets.ts).
  closeMergedTickets(event: PushEvent | ReleasePushEvent): Promise<number> {
    return this.mergedTickets.closeMergedTickets(event);
  }

  // The planner history reads live in PlannerHistory (./planner-history.ts).
  lastRunLabel(repository: string, issue: number): string | undefined {
    return this.plannerHistory.lastRunLabel(repository, issue);
  }

  plannerWorkerLabel(planner: Job): string | undefined {
    return this.plannerHistory.plannerWorkerLabel(planner);
  }

  plannerReturnedToWorker(job: Job): boolean {
    return this.plannerHistory.plannerReturnedToWorker(job);
  }

  // The secret values a comment must not contain (AGENT_SECRETS, the forge token, the Epic reviewer
  // deploy keys read from the environment and the reviewer metadata token). Values never appear in errors.
  secretValues(): string[] {
    const reviewerKeys = [...(this.config.epicReviewers?.values() ?? [])].map((entry) => process.env[entry.keySecret]);
    return [
      ...Object.values(this.config.agentSecrets || {}),
      this.config.forgeAccess?.token,
      this.config.epicReviewerMetadataToken,
      this.config.legacyReleasePreparation?.apiKey,
      ...reviewerKeys,
    ].filter((value): value is string => typeof value === 'string' && value.length > 0);
  }

  // The epic review: a request from the human, or the last dependency closed, starts it (see EpicReviews in ./epic-review.ts).
  onEpicReviewRequest(event: ForgeEvent): Promise<string> {
    return this.epicReviews.onEpicReviewRequest(event);
  }

  startEpicReview(
    event: ForgeEvent,
    epic: Json,
    manual?: { headSha: string; children: { number: number; title: string }[] },
  ): Promise<boolean> {
    return this.epicReviews.startEpicReview(event, epic, manual);
  }

  // Is the commit of a CI run no longer the head of its pull request? Unknown (no access, error) counts as not stale.
  // The CI outcome steps live in CiOutcomes (./ci-outcome.ts); these keep the names the scheduler and the run lifecycle call.
  isStale(event: ForgeEvent): Promise<boolean> {
    return this.ciOutcomes.isStale(event);
  }

  commitGreen(event: ForgeEvent): Promise<boolean> {
    return this.ciOutcomes.commitGreen(event);
  }

  endPullOfClosedTicket(event: ForgeEvent): Promise<void> {
    return this.ciOutcomes.endPullOfClosedTicket(event);
  }

  commitRecovered(event: ForgeEvent): Promise<boolean> {
    return this.ciOutcomes.commitRecovered(event);
  }

  handleCiInfrastructure(event: ForgeEvent): Promise<{ status: string } | null> {
    return this.ciOutcomes.handleCiInfrastructure(event);
  }

  checkRoundsAfterRun(job: Job): Promise<void> {
    return this.ciOutcomes.checkRoundsAfterRun(job);
  }

  roundsUsedUp(
    event: ForgeEvent,
    limitName: 'CONFLICT_ROUNDS' | 'MAX_ROUNDS' = 'MAX_ROUNDS',
    onMarked?: () => void,
  ): Promise<void> {
    return this.ciOutcomes.roundsUsedUp(event, limitName, onMarked);
  }

  markForHuman(
    event: ForgeEvent,
    text: string,
    reason = 'other',
    facts: Partial<Facts> = {},
    onMarked?: () => void,
    label?: HandOverOptions['label'],
  ): Promise<void> {
    return this.ciOutcomes.markForHuman(event, text, reason, facts, onMarked, label);
  }

  // A message for the human about the pull request (or, without one, the issue) of this event: kind handover, blocked, conflict or failed.
  tell(kind: string, event: ForgeEvent, facts: Partial<Facts> = {}): void {
    tellHuman(this, kind, event, facts);
  }

  // A hand-over that is not about an event: the release watch hands a release pull request to a human. The same comment, label and count as any other.
  handOverTarget(target: HandoverTarget, text: string, options: HandOverOptions): Promise<boolean> {
    return handOver(this.handoverDeps(), target, text, options);
  }

  // The same hand-over written through another forge server (a release of a repository hosted there): its forge and address, never the flat ones.
  handOverTargetVia(
    access: ForgeAccess,
    forge: Forge,
    target: HandoverTarget,
    text: string,
    options: HandOverOptions,
  ): Promise<boolean> {
    return handOver(
      { ...this.handoverDeps(), forge, config: { ...this.config, forgeAccess: access } },
      target,
      text,
      options,
    );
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
  // The daily digest lives in ../notify/daily-digest.ts; this keeps the entry point the tick and the tests use.
  sendDigest(now: number): Promise<boolean> {
    return this.digest.send(now);
  }

  // The loop's timers and its tick: see DispatchLoop (./dispatch-loop.ts).
  start(intervalMs = this.config.pollMs): Promise<void> {
    return this.loop.start(intervalMs);
  }
  stop(): void {
    this.loop.stop();
  }

  // Called by the composition root's scope at shutdown; the same as stop.
  dispose(): void {
    this.stop();
  }

  // Every OpenHands call passes the gate in ./openhands.ts (dry runs stop its writes there).
  api(
    method: string,
    path: string,
    body?: unknown,
    repository?: string,
    timeoutMs = this.config.timeoutMs,
    traceparent?: string,
  ): Promise<Response> {
    return this.openhands(method, path, body, repository, timeoutMs, traceparent);
  }

  // Each tick caller gets a fresh pass after earlier gated work settles.
  tick(): Promise<void> {
    return this.loop.tick();
  }
  /** The pass that is running now, if any (tests wait for it). */
  currentPass(): Promise<void> | null {
    return this.loop.currentPass();
  }
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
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
  // The operator's control writes live in ControlChanges (./control-changes.ts); these keep the names the HTTP and control callers use.
  changeControl(action: ControlAction, scope: ControlScope, reason: string): Promise<void> {
    return this.controlChanges.changeControl(action, scope, reason);
  }

  changeRuntimeLimits(override: { values: RuntimeLimitValues; minutes: number } | null, reason: string): Promise<void> {
    return this.controlChanges.changeRuntimeLimits(override, reason);
  }

  /** A control action the server refused after authentication is audited (see ControlChanges.recordRefusal). */
  recordControlRefusal(
    action: 'drain' | 'pause' | 'resume' | 'limits_set',
    scope?: { repository?: string; route?: string },
  ): Promise<void> {
    return this.controlChanges.recordRefusal(action, scope);
  }

  changeLimits(overrides: LimitOverrides | null, expiresInMinutes: number, reason: string): Promise<void> {
    return this.controlChanges.changeLimits(overrides, expiresInMinutes, reason);
  }

  // One pass of the loop: see DispatchPass (./dispatch-pass.ts).
  pass(): Promise<void> {
    return this.dispatchPass.run();
  }

  // The agent's pull request of a ticket sent to the planner is closed (see PullEnd, ./pull-end.ts).
  endOriginalPull(event: ForgeEvent, label: string): Promise<void> {
    return this.pullEnd.endOriginalPull(event, label);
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
    const sent = await this.backend.sendMessage(job.conversation_id!, text, job.event.repository.full_name, timeoutMs);
    if (!sent.ok) throw new Error('HTTP ' + sent.httpStatus);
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

  // The scheduler takes the origin once; retries and recovered jobs start their own roots.
  takeJobOrigin(job: Job): { context: Context | undefined; enqueuedAt: number } | undefined {
    return this.jobOrigins.take(job);
  }

  private rememberOrigin(job: Job): void {
    this.jobOrigins.remember(job);
  }

  startJob(job: Job, now: number, lock?: typeof DISPATCH_LOCK_HELD): ReturnType<Scheduler['startJob']> {
    const start = async () => {
      if (isReleasePlanAgentJob(job)) return startReleasePlanAgent(this.releaseHost, job, now);
      if (this.deliveryCheck.wantsScopeEvidence(job)) await this.deliveryCheck.captureScopeEvidence(job);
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
