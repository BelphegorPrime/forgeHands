// Shared shapes. The Forgejo and OpenHands payloads are untrusted JSON: they are read as `Json` and narrowed in the normalizers.
export type Json = any;

import type { HotfixWorkerBinding, ReleasePlanReview, RiskPolicy, ScenarioResult } from './types/contracts.ts';
import type { ForgeEndpoint, ForgeKind } from './types/forge.ts';
import type { FactoryProfiles, PinnedCheck } from './types/factory.ts';
import type { WorkflowPlans } from './types/workflow.ts';

/** A fetch request. `timeoutMs` bounds each attempt (see utils/resilient-fetch.ts) and replaces a hand-made AbortSignal.timeout. */
export type FetchInit = RequestInit & { timeoutMs?: number };

/** The HTTP client of the application: the resilient wrapper around the global fetch, or a double in a test. */
export type Fetch = (input: string | URL | Request, init?: FetchInit) => Promise<Response>;

export interface Logger {
  error: (...args: unknown[]) => void;
  log?: (...args: unknown[]) => void;
}

/** VERDICT_SOURCE: where the verdict of a review comes from. */
export type VerdictSource = 'comment' | 'review' | 'both';

/** REVIEWER_FAMILY_POLICY: whether the reviewer's executed model family must differ from the worker's. Off by default; set by the operator only. */
export type ReviewerFamilyPolicy = 'off' | 'preferred' | 'required';

export type ControlScope =
  { repository?: never; route?: never } | { repository: string; route?: never } | { route: string; repository?: never };
export type ControlAction = 'drain' | 'pause' | 'resume';
export interface ControlRecord {
  scope: string;
  action: ControlAction;
  since: string;
  actor: string;
  reason: string;
}
export type ControlState = 'running' | 'draining' | 'drained' | 'paused';
export interface ControlEntry {
  scope: string;
  state: ControlState;
  active_runs: number;
  since: string | null;
  actor: string | null;
  reason: string | null;
}
export type RouteKind =
  | 'issue'
  | 'pull_request'
  | 'ci_failure'
  | 'ci_success'
  | 'epic_done'
  | 'conflict'
  | 'sensitive_review'
  | 'main_red'
  | 'release'
  | 'release_plan';

export interface Route {
  profile: string;
  tier: string;
  maxIterations: number;
  maxBudget: number | null;
  maxConcurrent: number | null;
  kind: RouteKind;
  escalateTo: string | null;
  fallbackTo: string | null;
  /** "forgejo_token_secret": the AGENT_SECRETS entry that holds this route's own Forgejo token (the reviewer user); handed to this route's conversations as FORGEJO_TOKEN, to no other. */
  forgejoTokenSecret: string | null;
}

/** The deny list of a repository: a pattern (as written), its regular expression and why it needs a human (optional). */
export interface MergeRule {
  deny: RegExp[];
  patterns: string[];
  reasons: (string | null)[];
  /** Deny paths that may merge with an independent security review instead of a human (`two_keys`); empty by default. */
  twoKeys: RegExp[];
  twoKeyPatterns: string[];
  /** Optional `risk` policy of this entry (see agent/risk-config.ts); absent on legacy entries. */
  risk?: RiskPolicy;
}

export type NotifyLanguage = 'en' | 'de';

/** Actual scheduled provider infrastructure retry window (epoch milliseconds). */
export interface ProviderWait {
  from: number;
  until: number;
}
export const NOTIFY_KINDS = [
  'handover',
  'blocked',
  'conflict',
  'failed',
  'reminder',
  'stalled',
  'checks',
  'idle',
] as const;

/** What holds the queued and waiting jobs back, counted per job (see IdleReporter.idleCounts). `could_start`: a job that could start and did not. */
export interface IdleCounts {
  dependencies: number;
  files: number;
  quota: number;
  disk: number;
  hourly: number;
  concurrency: number;
  clone_breaker: number /** queued jobs held by a durable control hold (pause or drain) */;
  control: number;
  could_start: number /** waiting jobs of a dependency cycle (no way out by itself) */;
  cycle: number /** waiting jobs that wait, directly or transitively, behind a blocked pull request (see stuck.ts) */;
  stuck: number;
  /** queued jobs on a tier that the factory profile of their repository does not allow; absent when there is none */
  profile?: number;
}
/** The last pass in which something waited and nothing could start: since when, the counts, and the tiers whose quota holds the queued jobs. */
export interface IdleState {
  since: number;
  reasons: IdleCounts;
  tiers: string[] /** the dependency cycles of the ledger, as text (see cycleText) */;
  cycles: string[];
}

/** Notifications (SMTP_*, NOTIFY_*, HUMAN_MENTION): how the human hears of what needs him without the forge's mail. */
export interface NotifyConfig {
  smtp: {
    host: string;
    port: number;
    security: 'starttls' | 'tls' | 'none';
    user: string | null;
    password: string | null;
    from: string;
    to: string[];
    tlsVerify: boolean;
    ca: string | null;
  } | null;
  webhook: { url: string; auth: string | null } | null;
  /** Kinds that are sent at once (NOTIFY_IMMEDIATE); empty: none. */
  immediate: string[];
  /** NOTIFY_DIGEST: HH:MM in TZ, or null for no digest. */
  digest: string | null;
  language: NotifyLanguage;
  /** HUMAN_MENTION: false writes the hand-over comments without the @login, so that the forge sends no mail. */
  humanMention: boolean;
}

export interface ForgeAccess {
  url: string;
  token: string;
}

export interface BaseConfig {
  /** LOG_LEVEL and LOG_FILE: restart-only, read once when the services start. */
  log: LogConfig;
  /** TZ: the IANA time zone of the digest, the reminders and cron schedules; UTC when unset. */
  timezone: string;
  /** PRIORITY_LABELS: human- or control-API-added labels map to scheduling scores. */
  priorityLabels: Map<string, number>;
  /** PRIORITY_AGING_HOURS: interval for waiting-job priority aging. */
  priorityAgingHours: number;
  /** PRIORITY_INHERIT: whether dependencies inherit blocked-ticket priority. */
  priorityInherit: boolean;
  /** SPLIT_DEPTH: cap on automatic exhaustion splits in direct mode (0 to 10); 0 means unlimited. */
  splitDepth: number;

  /** FORGE: which forge ForgeHands talks to. */
  forge: ForgeKind;
  /** The webhook secret (FORGE_WEBHOOK_SECRET); the field keeps its first name. */
  forgejoSecret: string;
  allowedRepos: Set<string>;
  allowedSenders: Set<string> | null;
  statusToken: string | null;
  controlToken: string | null;
  /** Optional dedicated Forgejo service identity for operator-backed priority changes, never given to workers. */
  priorityControl: { login: string; token: string } | null;
  /** AUDIT_ANCHOR_*: the repository outside the ledger that keeps the newest audit link, with its own credential. Null when off. See agent/audit-anchor.ts. */
  auditAnchor?: { repository: string; branch: string; token: string } | null;
  /** STATUS_PUBLIC=1: without STATUS_TOKEN the status page and the metrics are open to everybody who can reach the port. Off by default. */
  statusPublic: boolean;
  /** STATUS_COOKIE_SECURE=1: mark the status session cookie Secure behind a TLS-terminating proxy. Off by default; TLS on the socket is always Secure. */
  statusCookieSecure: boolean;
  dataFile: string;
  port: number;
  host: string;
  timeoutMs: number;
  maxBodyBytes: number;
  /** DRY_RUN: receive and judge as usual, change nothing. With `dryRunRepos` only those repositories are dry. */
  dryRun: boolean;
  dryRunRepos: Set<string>;
  /** RELEASE_REPOS: opt-in release settings per repository. Empty when unset; release routes stay disabled. */
  releaseRepos: Map<string, ReleaseRepoSettings>;
  npmArtifactStatusDirectory?: string | null;
  /** RELEASE_ALLOWED_SENDERS plus HUMAN_LOGIN: the only logins that may authorize a release route. */
  releaseAllowedSenders: Set<string>;
  /** Forgejo command observation only; it confers no release authorization and starts no work. */
  releaseCommandRecord: boolean;
  /** RELEASE_TICKETS=1: a merged pull request with the release or hotfix label creates its tag and release. Null when off. */
  releaseTickets?: { releaseLabel: string; hotfixLabel: string } | null;
  /** Optional cutoff for held intents; no held intent is executable. */
  releaseHoldFrom?: number | null;
  /** A separate default-off cutoff for forwarding new signed intents to the RC proposal workflow only. */
  releaseProposalFrom?: number | null;
  releasePlanFrom?: number | null;
  releasePlanProfile?: string | null;
  /** RELEASE_BREAKING_MAJOR_PROPOSAL=on: a breaking selection on a minor plan proposes the next major. Off (default) keeps it blocked. */
  releaseBreakingMajorProposal?: boolean;
  /** Optional cutoff for signed, non-executable hotfix holds. */
  hotfixHoldFrom?: number | null;
  hotfixStageRoute?: string | null;
  hotfixStageFrom?: number | null;
}

// Release admission evidence is passed across webhook admission steps so the decision and its denial side effects operate on one stable sender and label.
export interface ReleaseAuthorization {
  repository: string;
  issue: number;
  label: string;
  login: string;
  deliveryId: string;
}

export type TraceConfig = null | { url: string; timeoutMs: number };

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
/** LOG_LEVEL and LOG_FILE: how much ForgeHands logs and whether it writes a file instead of stdout and stderr. */
export interface LogConfig {
  level: LogLevel;
  file: string | null;
}

/** Dedicated, opt-in GitLab preparation connection; never forwarded to an ordinary worker. */
export interface LegacyReleasePreparationConfig {
  endpoint: string;
  apiKey: string;
  profile: string;
  deploymentIsolationConfirmed: boolean;
  repository: string;
  from: number;
}

/** The roles a repository can be given a dedicated credential for (see docs/configuration.md, repository-role credentials). `reader` is the clone and read identity: it is kept apart from the write identities and never shared with them. */
export type RepositoryCredentialRole = 'worker' | 'reviewer' | 'managedReviewer' | 'reader';

/** One role's credential: a static value resolved from the trusted environment, or the reserved sentinel that needs the credential broker. */
export type RepositoryCredential = { mode: 'static'; value: string } | { mode: 'broker-required' };

/** Keys are canonical lowercase `owner/repo` paths; a role that is omitted from an entry has no credential. */
export type RepositoryCredentials = ReadonlyMap<
  string,
  Readonly<Partial<Record<RepositoryCredentialRole, RepositoryCredential>>>
>;

/**
 * The trusted repository-to-instance routing snapshot read from the mounted config file. A canonical lowercase `owner/repo` key maps to
 * an instance name, or to null when its entry is ambiguous or malformed; a repository without an entry has no binding. The instance map
 * exposes only the name, URL and kind of each resolved instance, never a token or webhook secret.
 */
export type RepositoryInstanceRouting = {
  bindings: ReadonlyMap<string, string | null>;
  instances: ReadonlyMap<string, { url: string; kind: ForgeKind }>;
};

export interface DirectConfig extends BaseConfig {
  legacyReleasePreparation?: LegacyReleasePreparationConfig;
  /** factory_profiles from the trusted config file (runtime/config/factory-profiles.ts). Absent unless the operator sets it. */
  factoryProfiles?: FactoryProfiles;
  /** workflows from the trusted config file (runtime/config/workflows.ts). Validated and compiled at startup; nothing executes them yet. Absent unless the operator sets it. */
  workflows?: WorkflowPlans;
  /** openHands.repositoryCredentials from the trusted config file (decoded by runtime/config/repository-credentials.ts). Absent unless the operator sets it. */
  repositoryCredentials?: RepositoryCredentials;
  /** Top-level repositoryInstances from the trusted config file, decoded at startup; absent when no mounted file supplies it. */
  repositoryInstanceRouting?: RepositoryInstanceRouting;
  /** The forge servers of the trusted file's forges list, with their tokens: the release path builds one forge per server. Never logged. Absent without a file. */
  forgeInstances?: readonly ForgeEndpoint[];
  tracing: TraceConfig;
  apiUrl: string;
  apiKey: string;
  routes: Map<string, Route>;
  /** Provider block release (see provider-blocks.ts): switch, sweep limit per pass, quiet minutes after the last provider failure, releases per block. */
  providerBlocks: { release: boolean; sweepLimit: number; quietMs: number; maxReleases: number };
  /** RELEASE_SUGGESTION=1: the planner may suggest a release in its comment and with the release-suggested label. Off by default. */
  releaseSuggestion: boolean;
  /** Public model identifiers for aggregate attempt analytics. Empty by default. */
  attemptPublicModels?: ReadonlySet<string>;
  mergePolicy: Map<string, MergeRule>;
  mergeMethod: string;
  changesLabel: string;
  agentSecrets: Record<string, string>;
  workspaceDir: string;
  /** WORKSPACE_CLEANUP_DIR: where the workspace is mounted in this container; null switches the cleanup and the disk guard off. */
  workspaceCleanupDir: string | null;
  /** WORKSPACE_CLEANUP_DRY: the cleanup logs what it would delete and deletes nothing. */
  workspaceCleanupDry: boolean;
  /** WORKSPACE_KEEP_HOURS / WORKSPACE_KEEP_FAILED_HOURS: how long after its end a finished (failed) run keeps its directory. */
  workspaceKeepHours: number;
  workspaceKeepFailedHours: number;
  /** WORKSPACE_ORPHAN_HOURS: a directory that no ledger job names is deleted once its modification time is this old. */
  workspaceOrphanHours: number;
  /** DISK_WARN_PERCENT (0 = off) and DISK_MIN_FREE_GB (0 = off): the disk guard. */
  diskWarnPercent: number;
  diskMinFreeGb: number;
  maxConcurrent: number;
  maxConcurrentPerTier: number;
  maxRunsPerHour: number;
  repoWeights: Map<string, number>;
  maxRunMs: number;
  maxRounds: number;
  /** Conflict rounds per issue; they are not counted against maxRounds. */
  conflictRounds: number;
  escalateFromRound: number;
  /** API access (FORGE_URL and FORGE_TOKEN, or FORGEJO_URL and FORGEJO_TOKEN). */
  forgeAccess: ForgeAccess | null;
  blockedLabel: string;
  /** NEEDS_HUMAN_LABEL (default ai:needs-human): the one label the ticket watchdog puts on a worker ticket that ended NEEDS_HUMAN_RUNS runs in a row without a delivery. */
  needsHumanLabel: string;
  /** NEEDS_HUMAN_RUNS (default 3, 0 = off, at most 20): how many runs in a row may end without a delivery before the ticket watchdog calls a human. See review-sweep.ts. */
  needsHumanRuns: number;
  /** OPERATOR_LABEL: a ticket with this label is work for an operator; no run starts on it (see agent/operator.ts). */
  operatorLabel: string;
  updateBranches: boolean;
  /** REVIEW_WITHOUT_CI: a pull request in a repository without any workflow file is reviewed without waiting for a green CI run. */
  reviewWithoutCi: boolean;
  /** CLOSE_PULL_ON_CLOSED_TICKET: a CI event of an agent pull request whose ticket is closed closes that pull request, with a comment; its branch stays. */
  closePullOnClosedTicket: boolean;
  /** BRANCH_CLEANUP_MINUTES (0 = off, at most 1440): how often a sweep deletes the branches of merged agent pull requests (see BranchCleanup). */
  branchCleanupMinutes: number;
  /** CHECKS_FROM_CI: the forge's check result of the head is given to the reviewer as data, and a failed head never gets an OK verdict (see agent/checks.ts). */
  checksFromCi: boolean;
  waitForSameFiles: boolean;
  branchUpdateDelayMs: number;
  branchUpdateMinIntervalMs: number;
  minReviewChars: number;
  /** VERDICT_SOURCE: a `Verdict:` comment with the approval label (comment), native Forgejo reviews (review) or either (both). */
  verdictSource: VerdictSource;
  /** REVIEWER_FAMILY_POLICY: off (default), preferred (report an unknown or same family) or required (hold the run on it). See agent/reviewer-family.ts. */
  reviewerFamilyPolicy?: ReviewerFamilyPolicy;
  /** REPO_CONTRACT_GATE: the merge gate also applies `.forgehands/contract.yaml` of the base branch. Off by default. See agent/contract-gate.ts. */
  repoContractGate?: boolean;
  /** DOCUMENTATION_DRIFT_REPORT: comment when a mapped document was not changed with its sources. Off by default. See agent/documentation-drift.ts. */
  documentationDriftReport?: boolean;
  /** AGENTS_MD_CHECK: a weekly ticket for what AGENTS.md names and the repository does not have. Off by default. See agent/agents-md-check.ts. */
  agentsMdCheck?: boolean;
  /** REQUIRED_APPROVALS: how many distinct reviewers must approve the head commit (review and both). */
  requiredApprovals: number;
  approvalGraceMs: number;
  errorRetries: number;
  /** RESUME_ATTEMPTS: how often a run that ended stuck or timed out continues on its own conversation (one message, then run again); 0 switches it off. */
  resumeAttempts: number;
  /** PAUSE_RESUMES: how often a run that was paused (an interruption: an OpenHands restart, or a stop of the operator) continues on its own conversation.
   * Its own budget, apart from RESUME_ATTEMPTS; 0 switches the resume off (the run is then handed to the human, never split). */
  pauseResumes: number;
  /** FAILURE_ESCALATE: a round that is still stuck, timed out or out of iterations then starts once more on the profile of its escalate_to route (once per head commit); so does an issue run that finished twice without a delivery. 0 switches it off. */
  failureEscalate: boolean;
  quotaHoldMaxMs: number;
  quotaGiveUpMs: number;
  splitLabel: string | null;
  /** TICKET_PREFLIGHT (on by default, 0 = off): a worker's ticket that breaks a rule of src/agent/preflight.ts starts no run. */
  ticketPreflight: boolean;
  /** TICKET_PREFLIGHT_BLOCK: the rule numbers (1 to 4) whose findings reject a ticket; the other findings are advisory. Default [2, 3]. */
  ticketPreflightBlock: number[];
  /** TICKET_SIZE_FILES and TICKET_SIZE_STEPS: the size budget of a worker's ticket (rule 7 of the pre-flight): the most files in Files and steps in Steps. Default 3 and 6. */
  ticketSizeFiles: number;
  ticketSizeSteps: number;
  archiveAfterDays: number;
  /** REVERT_RETRIES (0 = off, at most 5): how often a ticket whose change was reverted after a red default branch is started again. See Dispatcher.revertMerged. */
  revertRetries: number;
  /** REVIEW_SWEEP_MINUTES (0 = off): how often a head without a review in the ledger is looked for and reviewed. See ReviewSweep. */
  reviewSweepMinutes: number;
  /** STUCK_PR_MINUTES (0 = off, at most 10080): how long an agent pull request may sit with a NOT OK verdict and nothing running before the watchdog blocks it. See stuck.ts. */
  stuckPrMinutes: number;
  /** TICKET_STALL_MINUTES (0 = off, at most 10080): how long after its last run an open ticket with no pull request may sit without a delivery before the ticket watchdog acts. See review-sweep.ts. */
  ticketStallMinutes: number;
  /** EPIC_GAP_REPLAN (default 2, 0 = off, at most 5): how often an epic that the review found open goes back to the planner before a human is called. See epic-gaps.ts. */
  epicGapReplan: number;
  /** EPIC_GAP_LABELS: normalized epic replan labels, empty by default. */
  epicGapLabels: string[];
  /** EPIC_GAP_MAX_TICKETS (default 3, 1 to 20): at most this many new small tickets the planner may write in the second and later replan of an epic. */
  epicGapMaxTickets: number;
  /** EPIC_GAP_STALL_MINUTES (default 180, 0 = off, at most 10080): how long after its replan run ended an epic without new open sub-issues waits before
   * ForgeHands decides (re-review or human). See epic-gaps.ts (sweep). */
  epicGapStallMinutes: number;
  /** DELETE_AFTER_DAYS (0 = off): an archived run that ended this long ago loses its conversation in OpenHands. See TicketCleanup.deleteOld. */
  deleteAfterDays: number;
  /** The days after which a failed (or deleted) run's conversation goes: DELETE_FAILED_AFTER_DAYS, or DELETE_AFTER_DAYS when that is 0. */
  deleteFailedAfterDays: number;
  /** RUN_HISTORY (default off): opt in to planned run history capture. */
  runHistory: boolean;
  /** RUN_HISTORY_PARENT_CONTEXT (default off): include bounded local history evidence for a verified parent issue. */
  runHistoryParentContext: boolean;
  /** RUN_HISTORY_DAYS (default 90, 0 = unlimited): retention for planned ledger-side history, independent of conversation deletion. */
  runHistoryDays: number;
  runHistoryTicketSnapshot: boolean;
  /** LEDGER_SYNC_HOURS: the hour step of the ledger sync's cron schedule (1 to 23); 0 = off. */
  ledgerSyncHours: number;
  /** The ledger sync's cron schedule: the hour step LEDGER_SYNC_HOURS, in TZ; null when the sync is off (LEDGER_SYNC_HOURS=0). */
  ledgerSyncSchedule: string | null;
  /** STATUS_HIDE_DAYS: closed tickets whose last activity is older than this many days are not on the status page (0 = hide nothing). */
  statusHideDays: number;
  /** DASHBOARD_WS_MAX_CLIENTS (default 50, 1 to 1000): how many dashboard WebSocket clients may be connected at once; the next one is refused with close code 1013. */
  dashboardMaxClients: number;
  remindAfterDays: number;
  remindMax: number;
  staleLabel: string | null;
  humanLogin: string | null;
  /** COMMENT_RESTARTS: how often a comment of HUMAN_LOGIN may start a failed or handed-over run again, per issue and label; 0 switches it off. */
  commentRestarts: number;
  /** PLAN_ANSWER_RESTARTS: a planner that finished without sub-issues starts again on a comment of HUMAN_LOGIN (0: off). See Dispatcher.planAnswer. */
  planAnswerRestarts: number;
  /** DECISION_INBOX=1: a final hand-back is recorded as a decision that HUMAN_LOGIN answers with /decision on the issue (default off). */
  decisionInbox: boolean;
  /** STALL_ALERT_MINUTES: a notification when nothing has started for this long while work waits on a hold that is not a dependency (0 = off). */
  stallAlertMinutes: number;
  /** IDLE_ALERT_HOURS (0 = off): hours without a start before the idle alarm. */
  idleAlertHours: number;
  /** NUDGE_AT_PERCENT: the share of a worker run's iteration limit after which, without a branch ai/issue-<n>, the run is nudged (0 = off). */
  nudgeAtPercent: number;
  /** NUDGE_MESSAGE: the text of the nudge instead of the default (null: the default). */
  nudgeMessage: string | null;
  /** NUDGE_TIMEOUT_SECONDS in milliseconds: how long a nudge may take to be answered (a message to a running conversation waits for its agent step). */
  nudgeTimeoutMs: number;
  notify: NotifyConfig;
  securityReviewers: Set<string> | null;
  approvedLabel: string;
  /** TWO_KEYS_HOLD_MINUTES: a two-key merge waits this long after both keys approved (0: merges at once). See Merger.holdGate. */
  twoKeysHoldMinutes: number;
  /** HOLD_LABEL: while this label is on a pull request, its two-key merge waits. */
  holdLabel: string;
  /** TWO_KEYS_DAILY_LIMIT: merges through two keys per repository in 24 hours (0: no limit). See Merger.twoKeysToday. */
  twoKeysDailyLimit: number;
  /** REVERT_ON_RED: a CI run that fails on the default branch for a commit ForgeHands merged is answered (see Dispatcher.onMainFailure). */
  revertOnRed: boolean;
  /** REVERT_WINDOW_MINUTES: how long after a merge a red default branch still counts as this merge's doing. */
  revertWindowMinutes: number;
  /** REVERT_RATE_ALERT (percent, 0 = off): a repository whose revert rate of 30 days is above it gets one `failed` notice a day. See RevertKeeper.checkRevertRate. */
  revertRateAlert: number;
  /** REVERT_RATE_MIN_MERGES: the revert rate alert waits until this many merges are in the 30-day window. */
  revertRateMinMerges: number;
  /** RERUN_TIMEOUT_MINUTES (0 = off, at most 1440): how long a rerun of a failed run may take before the red default branch is reverted. See Dispatcher.rerunBeforeRevert. */
  rerunTimeoutMinutes: number;
  botAuthors: Set<string>;
  botBranchPrefixes: string[];
  botRepos: Set<string>;
  botFixRounds: number;
  epicLabels: Set<string>;
  /** EPIC_CLOSE_HOLD_REPOS: allowlisted repositories with guarded ForgeHands merge-driven Epic close paths. */
  epicCloseHoldRepos: Set<string>;
  /** EPIC_MANAGED_REPOS: allowlisted repositories opting into ForgeHands-managed Epic E2E paths. */
  epicManagedRepos: Set<string>;
  /** EPIC_REVIEWERS: per managed repository, the reviewer's agent profile and deploy-key metadata. */
  epicReviewers: Map<string, { profile: string; keySecret: string; keyId: number; fingerprint: string }>;
  /** EPIC_REVIEWER_METADATA_TOKEN: the reviewer's key metadata token; null until the sub-issue that reads it. */
  epicReviewerMetadataToken: string | null;
  pollMs: number;
  jobsFile: string;
  /** RECURRING_REASON_MIN (0 = off, at most 50): how many NOT OK points with the same normalized reason in 14 days file a ticket for a check. See src/agent/recurring.ts. */
  recurringReasonMin: number;
}

export type Config = DirectConfig;

/** The state of the clone breaker (see agent/clone-breaker.ts): `closed` starts work, `open` holds every new start, `half_open` may admit one trial. */
export type BreakerState = 'closed' | 'open' | 'half_open';

/** The normalized class of a confirmed clone failure. Raw clone output never gets here: only this class, the repository, the time and the conversation. */
export const CLONE_FAILURE_CLASSES = [
  'clone_failed',
  'repository_not_found',
  'host_misconfigured',
  'auth_failed',
] as const;
export type CloneFailureClass = (typeof CLONE_FAILURE_CLASSES)[number];

/** One confirmed clone failure, kept only while it can count toward the threshold (ten minutes). */
export interface CloneFailureRecord {
  class: CloneFailureClass;
  /** The repository's full name, lower case; never a clone URL with credentials. */
  repository: string;
  /** When the failure was confirmed (ms). */
  at: number;
  /** The conversation that reported it: one failure per conversation while it is eligible, so a replay cannot count again. */
  conversation: string;
}

/** The one half-open trial the breaker admits. The reservation is claimed before its conversation starts, and its claimant owns it. */
export interface BreakerTrial {
  /** The job key (`repo#issue`) that claimed the trial. */
  owner: string;
  /** The conversation the start produced; null while the claim waits for the start. Only that conversation can settle the trial. */
  conversation: string | null;
  started: number;
  /** After this time without positive evidence the trial is inconclusive: the breaker reopens, it never closes on time alone. */
  deadline: number;
}

/** The durable clone breaker, kept in the ledger as `meta.clone_breaker` (see agent/clone-breaker.ts). A ledger without it starts closed. */
export interface CloneBreakerRecord {
  state: BreakerState;
  /** Counts the incidents: the one notification claim and a reopen belong to the same incident. */
  incident: number;
  opened_at: number | null;
  /** When the hold ends and one half-open trial may be admitted. */
  retry_at: number | null;
  trial: BreakerTrial | null;
  /** The incident's one notification was claimed; a reopen keeps it, a recovery clears it. */
  notified: boolean;
  failures: CloneFailureRecord[];
}

/** What the status views may publish: only the state and its timing, never the evidence. */
export interface BreakerSnapshot {
  state: BreakerState;
  /** When the current incident opened (ms); null while closed. */
  since: number | null;
  /** When the hold ends and one half-open trial may be admitted; null while closed. */
  retry_at: number | null;
  /** Until when the admitted trial may still give positive checkout evidence; null without a trial. */
  trial_until: number | null;
}

/** One provider failure attributed to a conversation and time. */
export interface ProviderFailureRecord {
  conversation: string;
  at: number;
}

/** Durable provider breaker state and its failure evidence. */
export interface ProviderBreakerRecord {
  state: BreakerState;
  opened_at: number | null;
  retry_at: number | null;
  trial: BreakerTrial | null;
  failures: ProviderFailureRecord[];
  /** Persisted only when a confirmed half-open recovery trial succeeds. */
  recovered_at?: number;
  /** When the tier last had a provider failure, open or closed: a block waits for a quiet period after it. */
  last_failure_at?: number;
}

/**
 * A provider block ForgeHands owns: the blocked label it added after a job's provider retries ran out. Only the exact label event
 * ForgeHands wrote qualifies for a release, so the label and its add receipt (`addId`, `addedAt`) are kept with it.
 */
export interface ProviderBlockRecord {
  repository: string;
  number: number;
  subject: 'issue' | 'pull';
  job: string;
  tier: string;
  route: string;
  /** The pull request's head when the subject is a pull request; null for an issue. */
  head: string | null;
  label: string;
  /** The forge login that added the label: the authenticated ForgeHands account. */
  actor: string;
  addId: number;
  addedAt: number;
  /** Releases the job had before this block was recorded; a release over `providerBlocks.maxReleases` is refused. */
  releases?: number;
}

/** One release of a provider block: `intent` is written before the label is removed, `released` once the job is queued again. */
export interface ProviderReleaseRecord {
  state: 'intent' | 'released';
  at: number;
  block: ProviderBlockRecord;
}

export interface RepositoryInfo {
  full_name: string;
  clone_url: string | null;
  html_url: string | null;
  default_branch: string | null;
}

export interface IssueInfo {
  number: number;
  title: string;
  body: string;
  html_url: string | null;
  comments: number;
  labels: string[];
}

export interface PullRequestRef {
  number: number;
  head_ref: string;
  html_url: string | null;
}

export interface CiInfo {
  run_id: number | string | null;
  workflow: string;
  commit_sha: string;
  status: string;
  html_url: string | null;
  /** The branch a push run ran on (the default branch or a release branch, REVERT_ON_RED); repository.default_branch stays the repository's default. */
  branch?: string;
}

interface BaseEvent {
  type: string;
  source: ForgeKind;
  repository: RepositoryInfo;
  sender: { login: string | null };
  delivery_id?: string;
  /** Labels last seen on the issue or pull request (set by the webhook handler in direct mode). */
  previous_labels?: string[] | null;
}

/** A normalized event about an issue or a pull request of an issue. */
export interface ForgeEvent extends BaseEvent {
  action?: string;
  label?: string;
  label_event?: boolean;
  /** Set only by webhook normalizers when the payload names the added label itself; the dispatcher strips it on ordinary paths, and it is never proof by itself. */
  native_label_added?: string;
  issue: IssueInfo;
  pull_request?: PullRequestRef;
  ci?: CiInfo;
  /** A pull request of a dependency bot (BOT_AUTHORS): there is no ticket, `issue` carries the pull request's own number, title and text. */
  bot?: boolean;
  epic?: {
    children: { number: number; title: string }[];
    head_sha?: string;
    release_plan_review?: ReleasePlanReview;
  };
  /** Internal signed proposal job only; never supplied by a webhook payload. */
  release_plan_profile?: string;
  base_sha?: string;
  /** A native review (VERDICT_SOURCE review or both) that triggered this event: who wrote it. */
  review?: { reviewer: string | null; human?: boolean; id?: string; commit?: string };
  /** The changed files that match the deny list of the merge policy (security review runs only). */
  protected_files?: string[];
  /** The factory profile of the repository requires this security review for the merge (security review runs only). */
  security_required?: boolean;
  /** A comment of HUMAN_LOGIN that started this run again (COMMENT_RESTARTS): the comment's id and its author. */
  comment?: { id: string; login: string | null; review_epic?: true };
  /** A body edit asks for a second review of a head that already has one: the review gets its own job key and clone directory. */
  rereview?: boolean;
  /** PR comment that earned the single same-head review attempt. */
  same_head_review?: { comment_id: number };
  /** A comment of HUMAN_LOGIN that started a planner again, because it had finished without sub-issues (PLAN_ANSWER_RESTARTS). */
  plan_answer?: boolean;
  /** A ticket started again because its change was reverted (REVERT_RETRIES): the message says so. */
  revert_retry?: boolean;
  /** A ticket started again by the ticket watchdog (TICKET_STALL_MINUTES): its last run ended without a delivery; the prompt says so. */
  stall_retry?: boolean;
  /** The exact risk tuple a security review runs for; set only for an enforced risk assessment. */
  risk_review?: { head: string; merge_base: string | null; policy_revision: string };
  /** Internal scope approval job only (its prompt is the scope-only one in prompt.ts); never supplied by a webhook, admission strips it. */
  scopeApproval?: { requestJobId: string; paths: string[] };
}

/** A push to the default branch. */
export interface PushEvent extends BaseEvent {
  type: 'push.default';
  after: string;
}

/** A commit on a branch that may be an agent's or a bot's pull request (REVIEW_WITHOUT_CI). `pull_request` is set when the event named the pull request itself. */
export interface BranchPushEvent extends BaseEvent {
  type: 'push.branch';
  branch: string;
  after: string;
  pull_request?: number;
}

/** A push to a release branch (release/<major>.<minor>) while pushes are on: only the reverts merged into that branch are read from it (see MergedTickets). */
export interface ReleasePushEvent extends BaseEvent {
  type: 'push.release';
  branch: string;
  after: string;
}

export interface BodyEditEvent extends BaseEvent {
  type: 'pull_request.body_edited';
  branch: string;
  after: string;
  pull_request: number;
}

export type NormalizedEvent = ForgeEvent | PushEvent | ReleasePushEvent | BranchPushEvent | BodyEditEvent;

export const isPushEvent = (event: NormalizedEvent): event is PushEvent => event.type === 'push.default';
export const isReleasePush = (event: NormalizedEvent): event is ReleasePushEvent => event.type === 'push.release';
export const isBranchPush = (event: NormalizedEvent): event is BranchPushEvent => event.type === 'push.branch';
export const isBodyEdit = (event: NormalizedEvent): event is BodyEditEvent => event.type === 'pull_request.body_edited';

/** Tokens of an LLM conversation, summed over its usage ids (default, condenser) and every LLM call (OpenHands' token_usages). */
export interface TokenTotals {
  prompt?: number;
  completion?: number;
  cache_read?: number;
  cache_write?: number;
  reasoning?: number;
}

export const REVIEW_VERDICTS = ['approved', 'changes_requested', 'blocked', 'no_verdict'] as const;
export const ATTEMPT_ID_MAX = 128;
export interface AttemptRecord {
  schemaVersion: 1;
  jobKey: string;
  conversationId: string;
  repository: string;
  issue: number | null;
  pullRequest: number | null;
  route: string;
  profile: string;
  tier: string;
  workflowKind: string;
  workflowStage: string;
  round: number;
  retry: number;
  queuedAt: number | null;
  startedAt: number;
  finishedAt: number | null;
  terminalReason: string | null;
  infrastructureKind: string | null;
  requestedModel: string | null;
  actualModel: string | null;
  actualProvider: string | null;
  tokens: TokenTotals | null;
  costAmount: number | null;
  costCurrency: string | null;
  reviewVerdict: (typeof REVIEW_VERDICTS)[number] | null;
}

// `dry`: a dry run judged and scheduled this job but started nothing. Not active, it never holds a slot or blocks an issue.
// `deleted`: the ticket (or pull request) was deleted in the forge; its waiting and queued jobs end here, without a hand-over (see dropDeleted).
export type JobStatus = 'waiting' | 'queued' | 'running' | 'done' | 'failed' | 'dry' | 'deleted';

/** A merge ForgeHands made (the ledger, kept 30 days): the merge commit when Forgejo reports it (REVERT_ON_RED), and whether two keys merged it. */
export interface MergeRecord {
  repository: string;
  number: number;
  branch: string;
  sha: string | null;
  merged_at: number;
  two_keys: boolean;
  /** The base branch the pull request was merged into. Absent on a record from before it was kept: that merge went to the default branch. */
  base?: string;
  /** The number of the revert pull request (ai/revert-<n>) that was merged for this merge. Set once. See revert-rate.ts. */
  reverted_by?: number;
  /** A red default branch after this merge needed a human: no revert route, a revert that went red, or a ticket blocked after its revert. */
  needed_human?: boolean;
  /** The red default branch after this merge was already red on the commit before it (a pre-existing failure): not reverted, not a revert cause. */
  pre_existing?: boolean;
}

/** Infrastructure CI retries, kept 30 days: one record per repository and commit. */
export interface InfraRetryRecord {
  repository: string;
  sha: string;
  retries: number;
  handed: boolean;
  at: number;
}

/** A rerun of the failed run of a red default branch that was green before the merge (RERUN_TIMEOUT_MINUTES), kept 30 days. Once per commit. */
export interface RerunRecord {
  repository: string;
  number: number;
  sha: string;
  run_id: number | string | null;
  at: number;
  /** running: the rerun was started; green or red: the run finished; timeout: it did not finish in time; unavailable: no rerun could be started. */
  state: 'running' | 'green' | 'red' | 'timeout' | 'unavailable';
  /** The event that found the red branch: a finished rerun resumes it (RevertKeeper.checkReruns). */
  event: ForgeEvent;
}

/** A revert of a merge that turned the default branch red (REVERT_RETRIES): the original ticket, the merge, and where the revert got to. */
export interface RevertRecord {
  repository: string;
  /** The original pull request (its number is the one of the revert branch ai/revert-<n>). */
  number: number;
  /** The ticket of the original pull request (ai/issue-<m>); 0 means review metadata only (bot or ticketless merge, or REVERT_RETRIES=0): no original ticket, nothing to reopen, comment or restart. */
  issue: number;
  sha: string;
  /** started: the revert run runs; merged: the revert pull request is merged; handled: done (or given to the human). */
  state: 'started' | 'merged' | 'handled';
  at: number;
  revert?: number;
  reopened?: boolean;
  commented?: boolean;
  restarted?: boolean;
  blocked?: boolean;
}

/** A two-key merge on hold (TWO_KEYS_HOLD_MINUTES), kept in the ledger per pull request ("repo#pr<n>"). `merge_after` is null while HOLD_LABEL is on. */
export interface Hold {
  repository: string;
  number: number;
  sha: string;
  since: number;
  merge_after: number | null;
  /** When the hold is looked at again (the timer in the dispatch tick, see Merger.recheckHolds). */
  check_at: number;
  /** Set only on a hold that the enforced risk policy added: the merge base and policy revision it was taken under (see Merger.holdGate). Absent on legacy holds. */
  risk_merge_base?: string | null;
  risk_policy_revision?: string;
}

/** An epic (EPIC_LABEL) that the epic review found still open, kept in the ledger per epic ("repo#n", lower case) until it is closed (see epic-gaps.ts).
 * `sha` is the default branch's head the last decision was taken at; `replans` counts the times the epic went back to the planner (EPIC_GAP_REPLAN);
 * `human` is true once the human was called (at `sha`), so the epic waits for him. `reason` is the first lines of the reviewer's comment. */
/** A ticket labelled OPERATOR_LABEL that ForgeHands has seen ("repo#n", lower case), kept until it is closed (see agent/operator.ts). `at` is when it was
 * first seen: the human is told once, and /status lists the ticket until it is closed. `title` is the ticket's title as the forge had it. */
export interface OperatorRecord {
  repository: string;
  issue: number;
  title: string;
  at: number;
}

export interface EpicGapDrafts {
  sha: string;
  tickets: { title: string; body: string }[];
  unresolved: number;
}

export interface EpicGapClaim {
  at: number;
  created: number[];
  labeled: boolean;
}

export interface EpicGapRecord {
  repository: string;
  issue: number;
  sha: string | null;
  at: number;
  replans: number;
  human: boolean;
  reason: string;
  claims?: Record<string, EpicGapClaim>;
  /** Set when the epic review was started once more after a replan run without new open sub-issues: the review that ends next decides with no
   * further replan (a human, when the epic is still open). `rereview_at` is when it was started. */
  rereview?: boolean;
  rereview_at?: number;
  /** The normalized "Not met" lines of the last epic review. */
  not_met?: string[];
  /** Links to the reviewer comments, oldest first, at most 5. */
  reviews?: string[];
  /** Drafts from the accepted reviewer comment for this exact head, never from a previous review. */
  drafts?: EpicGapDrafts;
}

/** An epic the epic sweep (REVIEW_SWEEP_MINUTES, see src/agent/epic-sweep.ts) looked at, kept per epic ("repo#n", lower case) while it is open.
 * `open` are its sub-issues still open at the last look, `deps` how many it has, `last_closed` the latest close of them (ms; the look's time when
 * the forge does not say). `sha` is the default branch's head the sweep last started the epic review at (`started_at`): one start per head. */
export interface EpicSweepRecord {
  repository: string;
  issue: number;
  deps: number;
  open: number[];
  last_closed: number;
  checked_at: number;
  sha: string | null;
  started_at: number | null;
}

/** A blocked agent pull request, kept in the ledger per pull request ("repo#pr<n>") while it is blocked or a human may unblock it (see stuck.ts).
 * `why`: `label` (BLOCKED_LABEL was there when ForgeHands looked), `stuck_rounds` (rounds used up) or `stuck_verdict` (NOT OK, nothing moved on).
 * `blocked` is true while the label is on; `eligible_at` is when the watchdog may block it (for `stuck_*` reasons, after STUCK_PR_MINUTES). */
export interface StuckRecord {
  repository: string;
  issue: number;
  number: number;
  sha: string;
  why: string;
  blocked: boolean;
  eligible_at: number;
  blocked_at: number | null;
}

/** A ticket the ticket watchdog found stalled (kept in the ledger per ticket, "repo#n"): `restarts` counts the runs it started once more, `human` is true
 * once the ticket carries NEEDS_HUMAN_LABEL and no more runs start for it. `run` is the id of the last run it acted on. `since` (when the human took the
 * label off) is when the runs that count start: an earlier run does not count. `count`, `error`, `title` and `url` are kept for the status list. See review-sweep.ts. */
export interface StalledRecord {
  repository: string;
  issue: number;
  run: string;
  restarts: number;
  human: boolean;
  at: number;
  since?: number;
  count?: number;
  error?: string;
  title?: string;
  url?: string;
}

/** Validated issue-scoped hand-back guard; this record is independent of job retention. */
export interface ScopeRequestRecord {
  jobId: string;
  paths: string[];
  phase: 'pending' | 'planning' | 'extended' | 'blocked';
  plannerJobId?: string;
  restartJobId?: string;
}

export interface Job {
  /** Set only by Dispatcher.enqueueRelease; legacy jobs never acquire release provenance. */
  releaseAuthorization?: ReleaseAuthorization;
  /** A release admission stays quarantined even when its proof is invalid or its former label route is repurposed. */
  heldRelease?: true;
  /** A private preparation draft exists; this is never publication approval. */
  legacyReleasePrepared?: true;
  /** Bounded, persisted read/poll attempts; a stopped preparation still owns its release slot. */
  legacyReleaseChecks?: number;
  legacyReleasePolls?: number;
  legacyReleaseStop?: 'unverified' | 'start_unconfirmed' | 'draft_invalid' | 'read_limit' | 'poll_limit';
  /** Internally staged; never supplied by a webhook or ticket. */
  hotfixWorker?: HotfixWorkerBinding;
  scopeHandback?: boolean;
  id: string;
  /** repo#issue:label[:commit] */
  key: string;
  label: string;
  event: ForgeEvent;
  status: JobStatus;
  created: number;
  attempts: number;
  waiting_for?: number[];
  /** Verified same-repository numbers in `waiting_for`; absent on legacy jobs, empty if none are verified. */
  waiting_for_local?: number[];
  /** The smallest issue number on the chain of `Part of #n` parents (src/agent/root-age.ts); set only when it differs from the own number. The scheduler sorts by it. */
  root?: number;
  /** The older issues whose files this one shares (WAIT_FOR_SAME_FILES); it starts when they are closed or their pull requests are gone. */
  waiting_for_files?: number[];
  waiting_for_run?: boolean;
  /** The resolved branch a run works from (a branch name, not a tag or full ref), set at admission: a worker's ticket's Base, or the base the forge reports for a pull request. Absent on older jobs and on jobs that need none. */
  base_branch?: string;
  conversation_id?: string;
  releasePlanInput?: { commit: string; baseline: string };
  started?: number;
  /** A planner run's dependencies when it started (sorted issue numbers). An answer to the plan counts the sub-issues created since (Dispatcher.planAnswer);
   * a job without it comes from before the snapshot existed. */
  deps_before?: number[];
  /** Verified same-repository open dependencies at planner start, eligible for inheritance if still open at completion. */
  local_parent_deps?: number[];
  finished?: number;
  result?: string;
  error?: string;
  cost?: number;
  /** Highest cost observed in the current conversation. */
  cost_seen?: number;
  next_try?: number;
  /** The label of the ticket that keeps this queued job from starting, or `unreadable`. See agent/ticket-hold.ts. */
  held_by?: string;
  retry_at?: number;
  rate_limited?: number;
  provider_fallbacks?: number; // runs moved to the fallback route because the own tier's provider failed (PROVIDER_FALLBACK_HOLD_MS)
  rate_limited_since?: number;
  verdict_retry?: number;
  round_reset?: boolean;
  escalated?: boolean;
  /** A worker issue run that ran out of iterations once, and whose pull request lists one of the ticket's Files: this run's iteration limit is doubled (see iterationLimitOf). */
  max_iterations_extended?: boolean;
  /** Stage A (RESUME_ATTEMPTS): how often the run was continued on its conversation, the state it stopped in before the latest continuation, when that
   * continuation started, and whether its message is still to be sent to OpenHands (the run call failed or was not answered yet). */
  resumes?: number;
  resumed_from?: string;
  resumed_at?: number;
  resume_pending?: boolean;
  /** PAUSE_RESUMES: how often the run was continued after it was paused (its own budget, counted apart from `resumes`). */
  pause_resumes?: number;
  /** Stage B (FAILURE_ESCALATE): a fresh run of a round on the profile of its escalate_to route, started after `escalated_after` (the state the run stopped in,
   * `no_delivery` for an issue run that finished twice without a delivery, or `handback` for a worker that handed its ticket back by a comment). It is not a follow-up round: it does not count against MAX_ROUNDS. */
  failure_escalation?: boolean;
  /** Forge login verified from the launched worker's token; absent when unknown or no conversation started. */
  scope_launch?: {
    login: string;
    issue_baseline?: { branchTip: string | null; pull: { pullNumber: number; head: string } | null };
  };
  round_start_head?: string;
  round_finding?: { file: string; title: string; route?: string; reviewer?: string };
  same_head_reviewer?: string;
  round_without_commit?: boolean;
  escalated_after?: string;
  /** The factory profile the latest run started with (see agent/factory-routes.ts); absent for a repository without one. */
  factory?: { profile: string; version: number; revision: string; max_iterations: number | null };
  /** The logical factory the run started under (runtime/config/logical-factories.ts); absent for the default factory and for ledgers from before it. */
  logical_factory?: string;
  /** The workflow checks of the factory profile, as they were when the review of a green commit was admitted. */
  checks?: PinnedCheck[];
  /** Label of the fallback route whose profile and tier this run started with, because the tier of its own route was on a quota hold. */
  fell_back?: string;
  /** Sticky marker: a run was successfully started on the fallback route because the base tier was on an active provider hold (not a quota-only hold). Separate from `fell_back` and from the `provider_fallbacks` cap counter; once set it is never cleared by a later start. */
  provider_fell_back?: boolean;
  archived?: boolean;
  /** DELETE_AFTER_DAYS: the conversation was deleted in OpenHands; the job and its numbers stay in the ledger. */
  conversation_deleted?: boolean;
  /** The issue of this job is closed in the forge: the status page lists it as closed, never as waiting or failed. */
  archived_view?: boolean;
  /** When the ledger sync (LEDGER_SYNC_HOURS) last asked the forge about this ticket; kept on every job of it, so the oldest-checked ticket goes first. */
  synced_at?: number;
  error_retry?: number;
  /** When the first infrastructure failure of the job was seen: a provider failure is retried for PROVIDER_RETRY_WINDOW_MS from it. */
  infra_since?: number;
  /** Infrastructure retries used so far (see infraBackoff): they cost no round and no escalation step. */
  infra_retry?: number;
  /** Provider blocks of this job that were released so far (see ProviderBlockRecord.releases). */
  provider_releases?: number;
  /** Kind of the last infrastructure failure (provider, clone or ci). */
  infra_kind?: string;
  /** Infrastructure failures by kind, for /status. */
  infra_failures?: Record<string, number>;
  /** Actual scheduled provider infrastructure retry window; replaced by each newly scheduled provider retry. */
  provider_retry_wait?: ProviderWait;
  delivery_retry?: number;
  /** Legacy, read only: clone hand-backs counted before they used infra_retry. retryInfra adds it to infra_retry and deletes it. */
  clone_retries?: number;
  /** A hand-back: the run was made once more because it handed the ticket back with "done, but nothing pushed" (once per job); the next run is told to push. */
  handback_retry?: boolean;
  handback_push?: boolean;
  /** Internal: the decision whose retry queued this job, written in the same ledger write as the queue. A claimed continuation is acknowledged only by this marker. */
  decision_id?: string;
  /** Internal: the block that the final hand-back of this run put on its issue: the label event's id, and when the ticket was last handed over then. */
  handback_block?: { id: number; at: number };
  /** The run delivered as a comment of the agent on this issue, which the run's issue blocks (its parent). */
  delivered_on?: number;
  /** The newest finished run of a ticket that had an open agent pull request when the ticket watchdog looked: the run produced it (it does not count as empty). */
  delivered_pr?: number;
  /** Observed token totals across this job's conversations. */
  tokens?: TokenTotals;
  /** Highest observed counts per field in the current conversation. */
  tokens_observed?: TokenTotals;
  /** Counts already checkpointed for Prometheus in the current conversation. */
  tokens_seen?: TokenTotals;
  /** Nudge (NUDGE_AT_PERCENT): the actions the run had used when it was nudged, once per conversation; kept on the job so a restart does not repeat it. */
  nudged?: number;
  /** The branch ai/issue-<n> exists, so the run needs no nudge: no more counting for this conversation. */
  nudge_settled?: boolean;
  /** A nudge was sent and its answer is not known yet (a timeout): its marker is looked for in the events before any resend, `tries` counts the sends. */
  nudge_pending?: { marker: string; tries: number; used: number; max: number };
  /** The nudge was sent the maximum number of times without a trace in the events: no more nudges for this conversation. */
  nudge_gave_up?: boolean;
  /** Dry run: the first message the conversation would have started with. */
  dry_prompt?: string;
  /** When the pull request of the ticket was merged, and by whom: ForgeHands itself ('agent') or somebody else ('human'). Kept on the newest job of the ticket. */
  merged_at?: number;
  merged_by?: 'agent' | 'human';
  /** When ForgeHands last saw the ticket closed (its close event, or a closed read after a push). A ticket that is open again after its merge was
   *  closed and reopened by somebody: a later push does not close it again (Dispatcher.closeMergedTickets). Kept on the newest job of the ticket. */
  closed_seen_at?: number;
  /** When the ticket was handed to a human (BLOCKED_LABEL), and when it was sent to the planner to be split (SPLIT_LABEL). */
  blocked_at?: number;
  split_at?: number;
}

export type NewJob = Omit<Job, 'id' | 'attempts'> & { attempts?: number };

export const REVIEW_ESCALATE_LABEL = 'ai:escalate';
export const REVIEW_HISTORY_LIMIT = 32;
export const REVIEW_FINDING_LIMIT = 64;
export const REVIEW_FINDING_KEY_LIMIT = 2048;
export const REVIEW_ESCALATION_TEXT_LIMIT = 5000;

export interface ReviewRoundRecord {
  at: number;
  seen: string[];
  previous?: {
    id: string;
    head: string;
    source: 'comment' | 'review';
    fingerprint: string;
    keys: string[];
    /** Standalone parsed marker lines in verdict order (`[]` = explicitly none, missing = legacy data). */
    blockingFindings?: string[];
    /** First accepted rejection head in the current sequence. */
    firstHead?: string;
  };
  escalation?: { id?: string; text: string; posted: boolean };
}

/** A NOT OK point of a reviewer verdict on a pull request head, normalized (RECURRING_REASON_MIN); kept 30 days. `url` links the verdict comment or review. */
export interface FindingRecord {
  repository: string;
  reason: string;
  number: number;
  sha: string;
  at: number;
  url?: string;
}

/** The ticket filed for a recurring reason ("repo|reason" in the ledger). Kept until it is needed no more: one per reason, see RecurringFindings. */
export interface FiledFinding {
  repository: string;
  reason: string;
  issue: number;
  filed_at: number;
  /** What the ticket of the AGENTS.md check named (see agent/agents-md-check.ts); absent for a recurring reason. */
  targets?: string[];
}

export interface ReleaseFieldContext {
  source: 'RELEASE_REPOS';
  repository: string;
  field: string;
}
/** How the artifact is checked after the tag: `timeoutMinutes` is how long to wait for it (absent: 60). */
export type ReleaseArtifact =
  | { kind: 'container'; image: string; tagForms?: string[]; timeoutMinutes?: number }
  | { kind: 'npm'; package: string; registry: string; timeoutMinutes?: number };
export interface ReleaseDeployment {
  repository: string;
  file: string;
  pinPattern: string;
}
/** One RELEASE_REPOS entry: the defaults are applied unless the JSON sets the field; the optional nested settings stay absent. */
export interface ReleaseRepoSettings {
  tagPattern: string;
  versionFiles: string[];
  changelogPath: string;
  prereleaseIdentifier: string;
  upgradeNotesPath?: string;
  artifact?: ReleaseArtifact;
  deployment?: ReleaseDeployment;
  /** Opt-in GitOps outcome observation: trusts only this lowercase Forge account login as status_publisher. */
  gitops?: { statusPublisher: string };
  /** Commit-status contexts that must be green at the merge commit before a ticket release. Absent refuses the release; [] states that no gate is wanted. */
  requiredChecks?: string[];
}
