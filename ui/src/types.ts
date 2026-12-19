export interface Summary {
  merged: number;
  merged_without_human: number;
  blocked: number;
  split: number;
  merge_seconds: { median: number | null; p90: number | null };
  rounds_per_merged: number | null;
  rounds_without_commit: number;
  review_retries: number;
  error_retries: number;
  infra_failures: number;
  infra_by_kind: Record<string, number>;
  cost: number;
  /** Tokens spent by the window's runs (prompt, completion, reasoning); null when no run reported a counter. */
  tokens: SpentTokens | null;
  /** Merges ForgeHands made in the window whose revert was merged; ratio 0 to 1, null without merges. */
  revert_rate: RevertRate;
}

/** Tokens spent (prompt, completion, reasoning); a counter nobody reported is null, and so is the total when none did. */
export interface SpentTokens {
  prompt: number | null;
  completion: number | null;
  reasoning: number | null;
  total: number | null;
}

/** One open ticket of the token ranking; `tokens` is prompt + completion + reasoning. */
export interface ExpensiveIssue {
  issue: string;
  issue_url: string | null;
  title: string;
  rounds: number;
  tokens: number;
  cost: number | null;
  runs: number;
}

/** One requested model of the attempt analytics: its attempts and the tokens they spent (null when none reported). */
export interface AttemptModelGroup {
  value: string;
  samples: number;
  spent: SpentTokens | null;
}

export interface RevertRate {
  merges: number;
  reverted: number;
  needed_human: number;
  ratio: number | null;
}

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

/** The part a run plays, from the configured route kind; absent for a route without a role. */
export type RunRole = 'planner' | 'worker' | 'reviewer' | 'security_review';

/** Token counters one run reported. A counter no run reported is absent; an explicit 0 is a value. */
export interface RunTokens {
  prompt?: number;
  completion?: number;
  cache_read?: number;
  cache_write?: number;
  reasoning?: number;
}

/** The five counters of a ticket's total, each summed over its runs (zero-filled, never absent). */
export interface TokenTotals {
  prompt: number;
  completion: number;
  cache_read: number;
  cache_write: number;
  reasoning: number;
}

/** Sums over the runs that reported them; `tokens` and `cost` are null when no run did (never 0). */
export interface UsageSum {
  tokens: TokenTotals | null;
  cost: number | null;
  runs: number;
  reported: number;
}

/** Sums of one role's runs; a counter or cost no run of the role reported is absent. */
export interface RunUsage {
  tokens?: RunTokens;
  cost?: number;
}

/** A ticket's usage over every job of it, with the same sums per route kind. */
export interface IssueUsage extends UsageSum {
  by_kind: Record<string, UsageSum>;
}

export interface Run {
  label: string;
  kind: string;
  role?: RunRole;
  status: string;
  result?: string;
  conversation: string | null;
  pr: number | null;
  started: string | null;
  finished: string | null;
  cost: number | null;
  tokens?: RunTokens;
}

export interface Issue {
  issue: string;
  issue_url: string | null;
  title: string;
  pr: number | null;
  pr_url: string | null;
  rounds: number;
  state: string;
  /** The '#n' numbers of the state line mapped to their issue addresses (same repository). */
  state_links?: Record<string, string>;
  /** The blocked pull requests (their issue numbers) this ticket waits behind, directly or through other tickets. */
  blocked_by_stuck?: number[];
  blocked_by_epic_gaps?: number[];
  /** The last merge decision of an open pull request (a refusal; a merged one leaves the list). */
  merge_decision?: { reason: string; at: string };
  closed?: true;
  runs: Run[];
  /** Missing on an older status response; the usage of every job of the ticket otherwise. */
  usage?: IssueUsage;
  /** Totals of the classified runs by role; absent when no run has a role. */
  usage_by_role?: Partial<Record<RunRole, RunUsage>>;
}

/** The factory health section of /status.json (see src/server/factory.ts). Counts by action, kind, reason or result count from `since`. */
export interface FactoryStatus {
  since: string;
  stalled_tickets: {
    count: number;
    actions: Record<string, number>;
    list: {
      issue: string;
      issue_url: string | null;
      action: 'restart' | 'human';
      restarts: number;
      run: string;
      since: string;
    }[];
  };
  stuck_pull_requests: {
    count: number;
    blocks: Record<string, number>;
    list: {
      issue: string;
      issue_url: string | null;
      pr: number;
      pr_url: string | null;
      reason: string;
      since: string;
    }[];
  };
  merge_decisions: {
    open: { issue: string; issue_url: string | null; pr: number; pr_url: string | null; reason: string; at: string }[];
    counts: { merged: number; not_merged: Record<string, number> };
  };
  handbacks: Record<string, number>;
  preflight: {
    results: Record<string, number>;
    rules: { rule: string; result: string; count: number }[];
    notes: {
      issue: string;
      issue_url: string | null;
      notes: string[];
      notes_links: Record<string, string>;
      at: string;
    }[];
  };
  epic_gaps: {
    count: number;
    actions: Record<string, number>;
    list: {
      issue: string;
      issue_url: string | null;
      action: 'replanned' | 'rereviewed' | 'handed';
      replans: number;
      max_replans: number;
      remaining: number | null;
      reviews: string[];
      reason: string;
      reason_links: Record<string, string>;
      since: string;
    }[];
  };
  epic_reviews: {
    count: number;
    list: { issue: string; issue_url: string | null; sub_issues: number; closed_since: string }[];
  };
  deleted_in_forge: number;
  operator_tickets: {
    count: number;
    list: { issue: string; issue_url: string | null; title: string; since: string }[];
  };
  revert_rate: { alert_percent: number | null };
}

/** The global clone breaker: open holds every new start, half_open admits one trial (see src/agent/clone-breaker.ts). Timing only, no evidence. */
export interface CloneBreakerStatus {
  state: 'closed' | 'open' | 'half_open';
  since: string | null;
  retry_at: string | null;
  trial_until: string | null;
}

/** A last-assessed explanatory risk snapshot from the ledger; never live gate authorization. */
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

export interface DashboardStatus {
  control?: {
    scopes: {
      scope: string;
      state: 'running' | 'paused' | 'draining' | 'drained';
      active_runs: number;
      since: string | null;
      reason: string | null;
      actor: string | null;
    }[];
    runtime_limits?: {
      configured: { max_concurrent: number; max_concurrent_per_tier: number; max_runs_per_hour: number };
      effective: { max_concurrent: number; max_concurrent_per_tier: Record<string, number>; max_runs_per_hour: number };
      expires_at: string | null;
      last_change: { action: string; at: number; actor: string; reason: string } | null;
    };
  };
  generated: string;
  limits: {
    running: number;
    max_concurrent: number;
    max_rounds: number;
    max_runs_per_hour: number;
  };
  clone_breaker: CloneBreakerStatus;
  provider_breakers?: Record<string, CloneBreakerStatus>;
  notify: { channels: string[]; immediate: string[]; digest: string | null };
  dry_run: { repositories: string[] | 'all'; would_write: unknown[] } | null;
  summary: Record<
    string,
    {
      last_7_days: Summary;
      last_30_days: Summary;
      tiers: Record<string, { last_7_days: TierStats; last_30_days: TierStats }>;
    }
  >;
  issues: Issue[];
  /** Terminal attempts of the last 30 days; the requested-model groups carry the tokens each model spent. Absent on an older response. */
  attempt_analytics?: { dimensions: { requested_model: AttemptModelGroup[] } };
  /** The ten open tickets that spent the most tokens (prompt, completion, reasoning), most first. */
  expensive: ExpensiveIssue[];
  /** The ten open issue tickets with the highest known cost, most first; kept as reported, not shown on the dashboard. */
  most_expensive_open_issues: { issue: string; issue_url: string | null; title: string; cost: number }[];
  /** Bounded, newest-first last-assessed risk snapshots under the current policy revision. */
  risk_assessments: RiskAssessment[];
  waiting_for_human: {
    repository: string;
    issue: number;
    issue_url: string | null;
    pr: number | null;
    pr_url: string | null;
    since: string;
    reason: string;
    reason_links: Record<string, string>;
  }[];
  factory: FactoryStatus;
  /** The decision inbox (DECISION_INBOX=1). Absent from older servers; empty while the feature is off. */
  decision_inbox?: DecisionInboxSnapshot;
}

export interface DecisionOption {
  id: string;
  label: string;
  consequence: string;
}

export interface DecisionItem {
  id: string;
  version: number;
  repository: string;
  issue: number;
  pr: number | null;
  issue_url: string | null;
  pr_url: string | null;
  kind: string;
  status: 'pending' | 'resolved' | 'rejected' | 'deferred' | 'expired' | 'stale';
  reason: string;
  scope: string;
  options: DecisionOption[];
  /** Null on a blocker row (legacy_handback, native_gate), which has no options. */
  recommendation: string | null;
  /** Null on a blocker row. */
  risk: string | null;
  provenance: string;
  evidence: { type: string; id: string; sha?: string }[];
  createdAt: string;
  /** Null on a blocker row: it has no window. */
  expiresAt: string | null;
  stale: boolean;
  resolvable: boolean;
}

export interface DecisionPage {
  items: DecisionItem[];
  page: number;
  limit: number;
  total: number;
}

export interface DecisionInboxSnapshot {
  enabled: boolean;
  pending_count: number;
  oldest_pending_age_seconds: number;
  items: DecisionItem[];
}
