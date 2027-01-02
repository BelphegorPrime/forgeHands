import type { AttemptAnalytics } from '../../agent/attempt-analytics.ts';
import { controlSnapshot } from '../../agent/control.ts';
import { limitsSnapshot, runtimeLimitSnapshot } from '../../agent/control-limits.ts';
import type { RevertRate } from '../../agent/revert-rate.ts';
import type { WorkspaceState } from '../../agent/workspace.ts';
import type { DryWrite } from '../../dry.ts';
import type { NpmArtifactStatus } from '../../release/npm-status.ts';
import type { BreakerState, IdleCounts, TokenTotals } from '../../types.ts';
import type { SpentTokens } from '../../utils/usage.ts';
import type { DecisionInboxSnapshot } from '../decision-inbox.ts';
import type { Factory } from '../factory.ts';

// The part a run plays, classified from the configured route kind (see issueRows); absent for a route that is unknown or has no role.
export type RunRole = 'planner' | 'worker' | 'reviewer' | 'security_review';

// Usage summed from the ledger's job totals without rounding. A metric is present only when at least one job reported it;
// an explicit zero is kept, and an empty bag is not created (see the sparse Job.tokens).
export interface RunUsage {
  tokens?: TokenTotals;
}

// One kind's usage inside a ticket: RunUsage plus how many jobs it counts and how many reported tokens.
export interface UsageBreakdown extends RunUsage {
  runs: number;
  reported: number;
}

// A ticket's usage. `runs` counts every job of the ticket (no status filter), `reported` those with at least one token field.
export interface IssueRunUsage extends UsageBreakdown {
  by_kind: Record<string, UsageBreakdown>;
}

// A type alias, not an interface: it carries the internal fields `created`, `infra_wait` and `held_by`, which buildStatus strips, so it is not the published Run schema.
export type Run = {
  label: string;
  kind: string;
  role?: RunRole;
  // The branch the run works from (see issueRows); absent when neither the job nor its repository names one.
  base_branch?: string;
  status: string;
  result: string | undefined;
  conversation: null;
  infra_wait: boolean;
  held_by: string | undefined;
  pr: number | null;
  started: string | null;
  finished: string | null;
  // The cost the run's job has in the ledger, unrounded and without a currency; null when unknown. No total is made of it.
  cost: number | null;
  retry_at: number | undefined;
  waiting_for: number[] | undefined;
  waiting_for_files: number[] | undefined;
  waiting_for_run: true | undefined;
  escalated: string | undefined;
  fell_back: string | undefined;
  delivered_on: number | undefined;
  created: number;
  resumes: number | undefined;
  escalated_after: string | undefined;
  // The run's tokens as OpenHands reported them when its conversations ended (see Dispatcher.countTokens); omitted when none were reported.
  tokens?: TokenTotals;
};

export interface Summary {
  merged: number;
  merged_without_human: number;
  blocked: number;
  split: number;
  // The merges ForgeHands made in the window and how many of them a merged revert undid (see revert-rate.ts); ratio is 0 to 1, null without merges.
  revert_rate: RevertRate;
  merge_seconds: { median: number | null; p90: number | null };
  rounds_per_merged: number | null;
  rounds_without_commit: number;
  review_retries: number;
  error_retries: number;
  infra_failures: number;
  infra_by_kind: Record<string, number>;
  // Tokens spent by the window's runs (prompt, completion, reasoning); null when no run reported one.
  tokens: SpentTokens | null;
}

// Runs of one tier in a window, counted from the ledger. `failed` has one entry per reason; `merged_share` is the share of the finished
// worker runs (kind issue) whose ticket has a merged pull request so far, null without such a run.
export interface TierStats {
  started: number;
  finished: number;
  failed: Record<string, number>;
  split: number;
  fell_back: number;
  escalated: number;
  worker_runs_finished: number;
  worker_runs_merged: number;
  merged_share: number | null;
}

// The tokens of the runs of one tier that started in the last 7 days (the sums of the runs' totals, see Dispatcher.countTokens).
export interface TierTokens {
  prompt: number;
  completion: number;
  cache_read: number;
}

// The clone breaker as the views publish it (see agent/clone-breaker.ts): state and timing only, never the failures or the trial's owner.
export interface CloneBreakerStatus {
  state: BreakerState;
  since: string | null;
  retry_at: string | null;
  trial_until: string | null;
}

// What the runs of one ticket used: tokens summed over the runs that reported them, in total and per run kind (worker, review, ...).
// A sum is null when no run reported it (older conversations), never 0; `runs` counts all runs of the kind,
// `reported` those with tokens, so a partial sum is visible as such.
export interface UsageSum {
  tokens: Required<TokenTotals> | null;
  runs: number;
  reported: number;
}

export interface IssueUsage extends UsageSum {
  by_kind: Record<string, UsageSum>;
}

// One of the most expensive open tickets (by prompt + completion + reasoning tokens).
export interface ExpensiveIssue {
  issue: string;
  issue_url: string | null;
  title: string;
  rounds: number;
  tokens: number;
  runs: number;
}

// A row of `most_expensive_open_issues`: the same ranking with fewer fields.
export type MostExpensiveIssue = Pick<ExpensiveIssue, 'issue' | 'issue_url' | 'title' | 'tokens'>;

// The latest explanatory risk snapshot of one pull request under the policy revision it was assessed with. This is a
// last-assessed record from the ledger, never evidence that a gate currently passes or that a merge may proceed.
export interface RiskAssessment {
  repository: string;
  pull_request: number;
  head: string;
  merge_base: string | null;
  assessed_at: string;
  policy_revision: string;
  mode: 'advisory' | 'enforced';
  severity: 'low' | 'elevated' | 'high' | 'unknown';
  matched_rule_ids: string[];
  required_checks: string[];
  migration_proof_checks: string[];
  security_review: boolean;
  human: boolean;
  missing_evidence: string[];
}

export interface LogicalFactoryStatus {
  id: string;
  repositories: string[];
  max_concurrent: number | null;
  max_starts_per_hour: number | null;
  running: number;
  started_last_hour: number;
}

export interface Status {
  npm_artifacts?: NpmArtifactStatus;
  generated: string;
  // The decision inbox (DECISION_INBOX=1): the pending count, the oldest pending age and the first page of pending items; empty while it is off.
  decision_inbox: DecisionInboxSnapshot;
  limits: {
    running: number;
    max_concurrent: number;
    max_rounds: number;
    max_runs_per_hour: number;
    // Each logical factory (epic #1607) with its budget and use now; absent unless the config file defines one.
    logical_factories?: LogicalFactoryStatus[];
  };
  // The durable clone breaker at this request (see agent/clone-breaker.ts): open holds every new start, half_open admits one trial.
  clone_breaker: CloneBreakerStatus;
  provider_breakers: Record<string, CloneBreakerStatus>;
  // Where the human is told (no secrets): the channels, the immediate kinds and the time of the digest.
  notify: { channels: string[]; immediate: string[]; digest: string | null };
  dry_run: { repositories: string[] | 'all'; would_write: DryWrite[] } | null;
  summary: Record<
    string,
    {
      last_7_days: Summary;
      last_30_days: Summary;
      tiers: Record<string, { last_7_days: TierStats; last_30_days: TierStats; tokens: TierTokens }>;
    }
  >;
  // blocked_by_stuck: the issues of the blocked pull requests this ticket waits behind (directly or through other tickets); state says so too.
  // blocked_by_epic_gaps: the same for the epics the epic review found open (see epic-gaps.ts).
  // merge_decision: on an open pull request, the last decision of the merger on it (why an approved pull request waits; see Merger.report).
  // state_links: the '#n' numbers of the state line mapped to their issue addresses (the same repository); the dashboard links them.
  issues: {
    issue: string;
    issue_url: string | null;
    title: string;
    pr: number | null;
    pr_url: string | null;
    rounds: number;
    /** Only when the factory profile of the repository allows fewer rounds than `limits.max_rounds`. */
    max_rounds?: number;
    state: string;
    state_links: Record<string, string>;
    blocked_by_stuck: number[];
    blocked_by_epic_gaps: number[];
    merge_decision?: { reason: string; at: string };
    closed?: true;
    runs: Omit<Run, 'created' | 'infra_wait' | 'held_by'>[];
    // The ticket's totals over every job, including unclassified and dry ones; the kind breakdown and the run counts stay additive.
    usage?: IssueRunUsage;
    // Totals of the classified runs only, by the role their configured route plays; omitted when no run has a role.
    usage_by_role?: Partial<Record<RunRole, RunUsage>>;
  }[];
  // Bounded, read-only analytics of the retained attempts (see agent/attempt-analytics.ts): separate groups by effective route,
  // requested and actual model and configured task kind, and the issue cohort.
  attempt_analytics: AttemptAnalytics;
  // The ten open tickets that used the most tokens so far (see IssueUsage); empty when no run reported tokens.
  expensive: ExpensiveIssue[];
  // The same ranking by tokens under its older key; always an array.
  most_expensive_open_issues: MostExpensiveIssue[];
  // The most recent risk snapshots of the ledger, newest first and bounded (see riskAssessments). Records under a policy
  // revision that is no longer configured are left out; a row explains an earlier decision and never authorizes a merge.
  risk_assessments: RiskAssessment[];
  // Closed tickets left out of `issues` because their last activity is older than STATUS_HIDE_DAYS (?all=1 shows them). Counters are not affected.
  hidden: number;
  control: {
    scopes: ReturnType<typeof controlSnapshot>;
    runtime_limits?: ReturnType<typeof runtimeLimitSnapshot>;
    limits: ReturnType<typeof limitsSnapshot>;
  };
  // Pull requests that wait for the human (REMIND_AFTER_DAYS), as the last daily look found them; epics the review found open wait too (pr: null).
  // issue_url / pr_url: the forge addresses of the ticket and its pull request (null without a forge); reason_links: as state_links.
  waiting_for_human: {
    repository: string;
    issue: number;
    issue_url: string | null;
    pr: number | null;
    pr_url: string | null;
    since: string;
    reason: string;
    reason_links: Record<string, string>;
    title?: string;
  }[];
  // The tickets on NEEDS_HUMAN_LABEL (the ticket watchdog's end state after NEEDS_HUMAN_RUNS runs in a row without a delivery), oldest first, at most 20.
  // count: the runs in a row; last_error: the last run's first line, redacted (null when none); url: the ticket's forge address (null without a forge).
  needs_human: {
    repository: string;
    number: number;
    title: string | null;
    url: string | null;
    count: number;
    last_error: string | null;
    since: string;
  }[];
  // The workspace cleanup (WORKSPACE_CLEANUP_DIR): the last pass, what it cleaned, the disk usage and a hold; null when it is off.
  workspace: WorkspaceState | null;
  // Only while work waits and nothing could start (the last dispatch pass): since when, what holds it back, and the tiers of the quota holds.
  idle?: { since: string; reasons: IdleCounts; quota_tiers: string[]; cycles: string[] };
  // The factory health section: what the dashboard shows about the watchdogs, merge decisions, hand-backs, pre-flight, epic review and deletions (see factory.ts).
  factory: Factory;
}
