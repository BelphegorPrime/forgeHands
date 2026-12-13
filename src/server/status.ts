import { CloneBreaker } from '../agent/clone-breaker.ts';
import { controlSnapshot } from '../agent/control.ts';
import { runtimeLimitSnapshot } from '../agent/control-limits.ts';
import { pendingEpics } from '../agent/epic-sweep.ts';
import { INFRA_KINDS } from '../agent/infra-failure.ts';
import { holdKey } from '../agent/merge.ts';
import type { TicketPreflight } from '../agent/preflight.ts';
import { ProviderBreaker } from '../agent/provider-breaker.ts';
import type { RevertRate } from '../agent/revert-rate.ts';
import { revertRate } from '../agent/revert-rate.ts';
import { behindBlocked, blockedTickets, stalledTickets } from '../agent/stuck.ts';
import type { WorkspaceState } from '../agent/workspace.ts';
import type { DryLog, DryWrite } from '../dry.ts';
import { isDry } from '../dry.ts';
import type { E2eState } from '../e2e/controller.ts';
import { notifyChannels } from '../notify/config.ts';
import type { JobStore } from '../store/jobs.ts';
import type {
  CloneBreakerState,
  DirectConfig,
  EpicGapRecord,
  IdleCounts,
  IdleState,
  Job,
  MergeRecord,
  TokenTotals,
} from '../types.ts';
import type { Factory } from './factory.ts';
import { buildFactory } from './factory.ts';
import { forgeItemUrl, issueLinksIn } from './forge-links.ts';

interface Run {
  label: string;
  kind: string;
  status: string;
  result: string | undefined;
  conversation: null;
  infra_wait: boolean;
  pr: number | null;
  started: string | null;
  finished: string | null;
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
  // The run's tokens as OpenHands reported them when its conversations ended (see Dispatcher.countTokens); null when none were reported.
  tokens: TokenTotals | null;
}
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
  cost: number;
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
  state: CloneBreakerState;
  since: string | null;
  retry_at: string | null;
  trial_until: string | null;
}
// What the runs of one ticket used: tokens and cost summed over the runs that reported them, in total and per run kind (worker, review, ...).
// A sum is null when no run reported it (older conversations, a provider without a price), never 0; `runs` counts all runs of the kind,
// `reported` those with tokens, so a partial sum is visible as such.
export interface UsageSum {
  tokens: Required<TokenTotals> | null;
  cost: number | null;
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
  cost: number | null;
  runs: number;
}

export interface Status {
  generated: string;
  limits: { running: number; max_concurrent: number; max_rounds: number; max_runs_per_hour: number };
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
    state: string;
    state_links: Record<string, string>;
    blocked_by_stuck: number[];
    blocked_by_epic_gaps: number[];
    merge_decision?: { reason: string; at: string };
    closed?: true;
    runs: Omit<Run, 'created' | 'infra_wait'>[];
    usage: IssueUsage;
  }[];
  // The ten open tickets that used the most tokens so far (see IssueUsage); empty when no run reported tokens.
  expensive: ExpensiveIssue[];
  // Closed tickets left out of `issues` because their last activity is older than STATUS_HIDE_DAYS (?all=1 shows them). Counters are not affected.
  hidden: number;
  control: { scopes: ReturnType<typeof controlSnapshot>; runtime_limits?: ReturnType<typeof runtimeLimitSnapshot> };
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
  // The workspace cleanup (WORKSPACE_CLEANUP_DIR): the last pass, what it cleaned, the disk usage and a hold; null when it is off.
  workspace: WorkspaceState | null;
  // Only while work waits and nothing could start (the last dispatch pass): since when, what holds it back, and the tiers of the quota holds.
  idle?: { since: string; reasons: IdleCounts; quota_tiers: string[]; cycles: string[] };
  // The end-to-end suite (E2E_REPO): null while it is off. Added by the server, which owns the controller (see app.ts).
  e2e?: E2eState | null;
  // The factory health section: what the dashboard shows about the watchdogs, merge decisions, hand-backs, pre-flight, epic review and deletions (see factory.ts).
  factory: Factory;
}

const DAY_MS = 24 * 3600 * 1000;

const iso = (value: number | null): string | null => (value === null ? null : new Date(value).toISOString());

// The published breaker view: normalize the durable record at `now` as the scheduler does, then keep only state and timing. Evidence,
// conversation ids and the trial's owner never leave the ledger.
function breakerStatus(snapshot: ReturnType<CloneBreaker['snapshot']>): CloneBreakerStatus {
  return {
    state: snapshot.state,
    since: iso(snapshot.since),
    retry_at: iso(snapshot.retry_at),
    trial_until: iso(snapshot.trial_until),
  };
}

const TOKEN_FIELDS = ['prompt', 'completion', 'cache_read', 'cache_write', 'reasoning'] as const;

const emptyUsage = (): UsageSum => ({ tokens: null, cost: null, runs: 0, reported: 0 });

function addUsage(sum: UsageSum, tokens: Partial<TokenTotals> | null, cost: number | null): void {
  sum.runs += 1;
  if (tokens) {
    const total = (sum.tokens ||= { prompt: 0, completion: 0, cache_read: 0, cache_write: 0, reasoning: 0 });
    for (const field of TOKEN_FIELDS) total[field] += finiteOrZero(tokens[field]);
    sum.reported += 1;
  }
  if (cost !== null) sum.cost = Math.round(((sum.cost ?? 0) + cost) * 1000) / 1000;
}

// The usage of one ticket from its runs (see IssueUsage).
export function issueUsage(
  runs: { kind: string; tokens: Partial<TokenTotals> | null; cost: number | null }[],
): IssueUsage {
  const usage: IssueUsage = { ...emptyUsage(), by_kind: {} };
  for (const run of runs) {
    addUsage(usage, run.tokens, run.cost);
    addUsage((usage.by_kind[run.kind] ||= emptyUsage()), run.tokens, run.cost);
  }
  return usage;
}

const spent = (tokens: Partial<TokenTotals> | null): number =>
  tokens ? (tokens.prompt || 0) + (tokens.completion || 0) + (tokens.reasoning || 0) : 0;

// The ten open tickets with the most tokens; tickets without reported tokens are left out.
export function expensiveIssues(
  issues: {
    issue: string;
    issue_url: string | null;
    title: string;
    rounds: number;
    closed?: true;
    usage: IssueUsage;
  }[],
  limit = 10,
): ExpensiveIssue[] {
  return issues
    .filter((issue) => !issue.closed && spent(issue.usage.tokens) > 0)
    .sort((a, b) => spent(b.usage.tokens) - spent(a.usage.tokens) || a.issue.localeCompare(b.issue))
    .slice(0, limit)
    .map((issue) => ({
      issue: issue.issue,
      issue_url: issue.issue_url,
      title: issue.title,
      rounds: issue.rounds,
      tokens: spent(issue.usage.tokens),
      cost: issue.usage.cost,
      runs: issue.usage.runs,
    }));
}

const FIX_ROUND_KINDS = new Set<string | undefined>(['pull_request', 'ci_failure']);

function webUrl(value: unknown): string | null {
  try {
    const url = new URL(String(value ?? ''));
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

// One row of `waiting_for_human` with the forge addresses of its ticket and pull request, and the '#n' numbers of its reason.
function waitingRow(
  config: DirectConfig,
  row: { repository: string; issue: number; pr: number | null; since: string; reason: string; title?: string },
) {
  return {
    ...row,
    issue_url: forgeItemUrl(config, row.repository, 'issue', row.issue),
    pr_url: row.pr ? forgeItemUrl(config, row.repository, 'pr', row.pr) : null,
    reason_links: issueLinksIn(config, row.repository, row.reason),
  };
}

// Nearest rank percentile of a sorted list; null for an empty one.
const percentile = (sorted: number[], p: number): number | null =>
  sorted.length ? sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] : null;

// What the ledger (30 days) says about the work of the last `days` days, per repository and over the tickets (repo#issue) of its jobs.
// A ticket counts as merged when ForgeHands merged its pull request or saw it merged (`merged_at`), as merged without a human when ForgeHands
// merged it and it was never handed to a human (BLOCKED_LABEL). Time to merge runs from the first run of the ticket (its trigger label).
// Retries and cost add up over the runs created in the window.
function summarize(
  config: DirectConfig,
  jobs: Job[],
  merges: MergeRecord[],
  days: number,
  now: number,
): Record<string, Summary> {
  const since = now - days * DAY_MS;
  const repos = new Map<string, Job[]>([...config.allowedRepos].map((repo): [string, Job[]] => [repo, []]));
  for (const job of jobs) {
    const repo = String(job.event?.repository?.full_name || job.key.split('#')[0]).toLowerCase();
    repos.set(repo, [...(repos.get(repo) || []), job]);
  }
  const result: Record<string, Summary> = {};
  for (const [repo, list] of repos) {
    const tickets = new Map<string, Job[]>();
    for (const job of list) tickets.set(job.key.split(':')[0], [...(tickets.get(job.key.split(':')[0]) || []), job]);
    const fresh = list.filter((job) => job.created >= since);
    const times: number[] = [];
    let merged = 0;
    let free = 0;
    let blocked = 0;
    let split = 0;
    let rounds = 0;
    for (const ticket of tickets.values()) {
      const mergedAt = Math.max(0, ...ticket.map((job) => job.merged_at || 0));
      const at = (field: 'blocked_at' | 'split_at') => Math.max(0, ...ticket.map((job) => job[field] || 0));
      if (at('blocked_at') >= since) blocked += 1;
      if (at('split_at') >= since) split += 1;
      if (!mergedAt || mergedAt < since) continue;
      merged += 1;
      if (ticket.some((job) => job.merged_at === mergedAt && job.merged_by === 'agent') && !at('blocked_at')) free += 1;
      times.push(Math.max(0, Math.round((mergedAt - Math.min(...ticket.map((job) => job.created))) / 1000)));
      rounds += ticket.filter(
        (job) =>
          FIX_ROUND_KINDS.has(config.routes.get(job.label)?.kind) &&
          !job.failure_escalation &&
          !job.round_without_commit &&
          (job.started || job.status !== 'failed'),
      ).length;
    }
    times.sort((a, b) => a - b);
    result[repo] = {
      merged,
      merged_without_human: free,
      blocked,
      split,
      revert_rate: revertRate(merges, repo, now, days * DAY_MS),
      merge_seconds: { median: percentile(times, 0.5), p90: percentile(times, 0.9) },
      rounds_per_merged: merged ? Math.round((rounds / merged) * 100) / 100 : null,
      rounds_without_commit: list.filter((job) => job.round_without_commit && (job.finished ?? job.created) >= since)
        .length,
      review_retries: fresh.reduce((sum, job) => sum + (job.verdict_retry || 0), 0),
      error_retries: fresh.reduce((sum, job) => sum + (job.error_retry || 0), 0),
      infra_failures: fresh.reduce((sum, job) => sum + (job.infra_retry ?? 0), 0),
      infra_by_kind: Object.fromEntries(
        INFRA_KINDS.map((kind) => [kind, fresh.reduce((sum, job) => sum + (job.infra_failures?.[kind] ?? 0), 0)]),
      ),
      cost: Math.round(fresh.reduce((sum, job) => sum + (job.cost || 0), 0) * 1000) / 1000,
    };
  }
  return result;
}

// Only fixed outcomes are public; a ledger result can contain private failure details.
const PUBLIC_RUN_RESULTS = new Set([
  'finished',
  'plan_question',
  'max_iterations',
  'error',
  'stuck',
  'timeout',
  'no_delivery',
  'handback',
  'dry',
  'deleted',
  'dropped: the ticket was closed before the run started',
]);

export const FAIL_REASONS = ['max_iterations', 'error', 'stuck', 'timeout', 'no_delivery', 'other'];

// The tier a run really ran on, from the ledger alone: the fallback route it started with, the escalation target of an escalated round, or its own route.
function tierOfJob(config: DirectConfig, job: Job): string | undefined {
  if (job.fell_back) return config.routes.get(job.fell_back)?.tier;
  const own = config.routes.get(job.label);
  return (job.escalated && own?.escalateTo ? config.routes.get(own.escalateTo) : own)?.tier;
}

const finiteOrZero = (value: number | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;
// Tokens per repository and tier for the runs that started within `days` days (their totals, see Dispatcher.countTokens).
function tokenStats(
  config: DirectConfig,
  jobs: Job[],
  days: number,
  now: number,
): Record<string, Record<string, TierTokens>> {
  const since = now - days * DAY_MS;
  const result: Record<string, Record<string, TierTokens>> = {};
  for (const job of jobs) {
    if (!job.tokens || !job.started || job.started < since) continue;
    const tier = tierOfJob(config, job);
    if (!tier) continue;
    const repo = String(job.event?.repository?.full_name || job.key.split('#')[0]).toLowerCase();
    const entry = ((result[repo] ||= {})[tier] ||= emptyTokens());
    entry.prompt += finiteOrZero(job.tokens.prompt);
    entry.completion += finiteOrZero(job.tokens.completion);
    entry.cache_read += finiteOrZero(job.tokens.cache_read);
  }
  return result;
}

const emptyTokens = (): TierTokens => ({ prompt: 0, completion: 0, cache_read: 0 });

// Runs per repository, tier and window (by the time the run started). A ticket sent to the planner counts for the tier of the run that held the
// split note. A worker run counts as merged when any job of its ticket carries `merged_at` (so a pull request merged later still counts).
function tierStats(
  config: DirectConfig,
  jobs: Job[],
  days: number,
  now: number,
): Record<string, Record<string, TierStats>> {
  const since = now - days * DAY_MS;
  const result: Record<string, Record<string, TierStats>> = {};
  const merged = new Set(jobs.filter((job) => job.merged_at).map((job) => job.key.split(':')[0]));
  const stats = (job: Job): TierStats | undefined => {
    const tier = tierOfJob(config, job);
    if (!tier) return undefined;
    const repo = String(job.event?.repository?.full_name || job.key.split('#')[0]).toLowerCase();
    return ((result[repo] ||= {})[tier] ||= {
      started: 0,
      finished: 0,
      failed: Object.fromEntries(FAIL_REASONS.map((reason) => [reason, 0])),
      split: 0,
      fell_back: 0,
      escalated: 0,
      worker_runs_finished: 0,
      worker_runs_merged: 0,
      merged_share: null,
    });
  };
  for (const job of jobs) {
    if (job.split_at && job.split_at >= since) {
      const entry = stats(job);
      if (entry) entry.split += 1;
    }
    if (!job.started || job.started < since) continue;
    const entry = stats(job);
    if (!entry) continue;
    entry.started += 1;
    if (job.fell_back) entry.fell_back += 1;
    if (job.escalated) entry.escalated += 1;
    if (job.status === 'done') {
      entry.finished += 1;
      if ((config.routes.get(job.label)?.kind || 'issue') === 'issue') {
        entry.worker_runs_finished += 1;
        if (merged.has(job.key.split(':')[0])) entry.worker_runs_merged += 1;
      }
    } else if (job.status === 'failed')
      entry.failed[FAIL_REASONS.includes(String(job.result)) ? String(job.result) : 'other'] += 1;
  }
  for (const tiers of Object.values(result))
    for (const entry of Object.values(tiers)) {
      entry.merged_share = entry.worker_runs_finished
        ? Math.round((entry.worker_runs_merged / entry.worker_runs_finished) * 100) / 100
        : null;
    }
  return result;
}

// What ForgeHands knows about the work in flight, from its ledger: per issue the runs, their kind, state and cost.
// Read only, no event text beyond the issue title; it says nothing about Forgejo's side (the pull request itself).
const KIND_TEXT: Record<string, string> = {
  issue: 'worker',
  pull_request: 'follow-up round',
  ci_failure: 'fix after red CI',
  ci_success: 'review',
  epic_done: 'epic review',
  conflict: 'conflict round',
  sensitive_review: 'security review',
  main_red: 'revert after red CI',
};

// A ticket the forge reports deleted: some of its jobs were dropped for that, and none of its jobs is waiting, queued or running any more.
const deletedTicket = (runs: Run[]): boolean =>
  runs.some((run) => run.status === 'deleted') &&
  !runs.some((run) => run.status === 'waiting' || run.status === 'queued' || run.status === 'running');

// A two-key merge on hold shows as the state of its pull request (TWO_KEYS_HOLD_MINUTES, HOLD_LABEL); null when none is held.
function holdState(config: DirectConfig, jobs: JobStore, key: string, pr: number | null): string | null {
  const hold = pr ? jobs.holds.get(holdKey(key.split(/[#!]/)[0], pr)) : undefined;
  if (!hold) return null;
  return hold.merge_after === null
    ? 'held: label ' + config.holdLabel + ' is on'
    : 'held until ' + new Date(hold.merge_after).toISOString().slice(11, 16) + ' UTC';
}

// One line for the current state of an issue, from its newest relevant run.
function stateOf(
  runs: Run[],
  maxRounds: number,
  rounds: number,
  conflictLimit: number,
  conflictRounds: number,
  hold: string | null = null,
): string {
  const active = runs.find((run) => run.status === 'running' || run.status === 'queued');
  // A queued run waits for the disk (DISK_MIN_FREE_GB); a running one is not touched by the hold.
  if (active && active.status === 'queued' && hold) return 'queued: ' + hold;
  if (active?.infra_wait) return 'queued: waiting for infrastructure retry';
  if (active && active.retry_at && active.status === 'queued')
    return (
      'model quota used up, ' +
      KIND_TEXT[active.kind] +
      ' tries again after ' +
      new Date(active.retry_at).toISOString().slice(11, 16) +
      ' UTC'
    );
  if (active)
    return (
      (active.status === 'queued' ? 'queued: ' : '') +
      KIND_TEXT[active.kind] +
      (active.status === 'running' ? ' running' : '') +
      (active.resumes ? ' (resumed)' : '') +
      (active.escalated_after
        ? ' (escalated after ' + active.escalated_after + ')'
        : active.escalated
          ? ' (escalated to ' + active.escalated + ')'
          : '') +
      (active.fell_back ? ' (fallback to ' + active.fell_back + ')' : '')
    );
  const waiting = runs.find((run) => run.status === 'waiting');
  if (waiting?.waiting_for_files?.length && !waiting.waiting_for?.length)
    return 'waiting for ' + waiting.waiting_for_files.map((n: number) => '#' + n).join(', ') + ' (same files)';
  if (waiting)
    return waiting.waiting_for_run
      ? 'CI result kept, waiting for the running agent to finish'
      : 'waiting for ' + (waiting.waiting_for || []).map((n: number) => '#' + n).join(', ');
  const last = runs[0];
  if (!last) return 'idle';
  if (last.status === 'dry') return KIND_TEXT[last.kind] + ' would start (dry run)';
  if (last.status === 'failed' && conflictRounds < conflictLimit)
    return KIND_TEXT[last.kind] + ' failed' + (last.result ? ' (' + last.result + ')' : '');
  if (last.delivered_on) return KIND_TEXT[last.kind] + ' done, delivered as a comment on #' + last.delivered_on;
  if (rounds >= maxRounds) return 'rounds used up (' + rounds + '/' + maxRounds + ')';
  if (conflictRounds >= conflictLimit) return 'conflict rounds used up (' + conflictRounds + '/' + conflictLimit + ')';
  if (last.status === 'failed') return KIND_TEXT[last.kind] + ' failed' + (last.result ? ' (' + last.result + ')' : '');
  return KIND_TEXT[last.kind] + ' done, waiting for the next event';
}

export type HumanWaitInput = {
  repository: string;
  issue: number;
  pr: number | null;
  since: number;
  reason: string;
  title?: string;
};

export function closedTickets(jobs: JobStore): Set<string> {
  const byIssue = new Map<string, boolean>();
  for (const job of jobs.list()) {
    const colon = job.key.indexOf(':');
    const key = colon === -1 ? job.key : job.key.slice(0, colon);
    // A legacy bare key still creates a ticket, but does not match the key + ':' closure prefix.
    byIssue.set(key, (byIssue.get(key) ?? true) && (colon === -1 || Boolean(job.archived_view)));
  }
  return new Set([...byIssue].filter(([, closed]) => closed).map(([key]) => key));
}

export function humanWaitRows(
  config: DirectConfig,
  jobs: JobStore,
  waiting: readonly HumanWaitInput[],
): Status['waiting_for_human'] {
  const closed = closedTickets(jobs);
  const latestIssueRun = new Map<string, Job>();
  for (const job of jobs.list()) {
    const base = job.key.split(':')[0];
    const route = config.routes.get(job.label);
    if (route?.kind === 'issue' && !job.event?.pull_request) latestIssueRun.set(base, job);
  }
  return [
    ...[...latestIssueRun].flatMap(([key, job]) => {
      if (job.result !== 'plan_question' || job.status !== 'done' || !job.finished || job.archived_view) return [];
      const labels = jobs.getLabels(key);
      if (
        !labels?.includes(job.label) ||
        [config.blockedLabel, config.holdLabel, config.operatorLabel].some((label) => labels.includes(label))
      )
        return [];
      return [
        waitingRow(config, {
          repository: job.event.repository.full_name,
          issue: job.event.issue.number,
          pr: null,
          since: new Date(job.finished).toISOString().slice(0, 10),
          reason: 'plan_question',
          title: job.event.issue.title,
        }),
      ];
    }),
    ...waiting
      .filter((entry) => !closed.has(entry.repository.toLowerCase() + '#' + entry.issue))
      .map((entry) =>
        waitingRow(config, {
          repository: entry.repository,
          issue: entry.issue,
          pr: entry.pr,
          since:
            entry.reason === 'operator_question'
              ? new Date(entry.since).toISOString()
              : new Date(entry.since).toISOString().slice(0, 10),
          reason: entry.reason,
          ...(entry.title ? { title: entry.title } : {}),
        }),
      ),
    ...[...jobs.stalled.values()]
      .filter((record) => record.human && !closed.has(record.repository.toLowerCase() + '#' + record.issue))
      .map((record) =>
        waitingRow(config, {
          repository: record.repository,
          issue: record.issue,
          pr: null,
          since: new Date(record.at).toISOString().slice(0, 10),
          reason: 'stalled_ticket',
        }),
      ),
    ...[...jobs.epicGaps.values()]
      .filter((record: EpicGapRecord) => record.human && !closed.has(record.repository + '#' + record.issue))
      .map((record: EpicGapRecord) => {
        const remaining = record.not_met?.length;
        const gaps = remaining === undefined ? '' : `, ${remaining} gap${remaining === 1 ? '' : 's'} left`;
        const reason = `epic stays open after its review: ${record.reason} (replan ${record.replans} of ${config.epicGapReplan}${gaps})`;
        return waitingRow(config, {
          repository: record.repository,
          issue: record.issue,
          pr: null,
          since: new Date(record.at).toISOString().slice(0, 10),
          reason,
        });
      }),
  ];
}

export function buildStatus(
  config: DirectConfig,
  jobs: JobStore,
  now = Date.now(),
  dry?: DryLog,
  waiting: HumanWaitInput[] = [],
  workspace: WorkspaceState | null = null,
  options: {
    all?: boolean;
    idle?: IdleState | null;
    decisions?: Map<string, { reason: string; at: number }>;
    preflight?: TicketPreflight | null;
  } = {},
): Status {
  const runtimeLimits = runtimeLimitSnapshot(config, jobs, now);
  const byIssue = new Map<
    string,
    {
      key: string;
      title: string;
      issueUrl: string | null;
      prUrl: string | null;
      runs: Run[];
      fixRounds: number;
      conflictRounds: number;
      last: number;
    }
  >();
  const latestIssueRun = new Map<string, Job>();
  for (const job of jobs.list()) {
    const base = job.key.split(':')[0];
    const route = config.routes.get(job.label);
    if (route?.kind === 'issue' && !job.event?.pull_request) latestIssueRun.set(base, job);
    const run: Run = {
      label: job.label,
      kind: route?.kind || 'issue',
      status: job.status,
      result: job.result && PUBLIC_RUN_RESULTS.has(job.result) ? job.result : undefined,
      conversation: null,
      infra_wait: job.status === 'queued' && (job.infra_retry ?? 0) > 0,
      pr: job.event?.pull_request?.number || null,
      started: job.started ? new Date(job.started).toISOString() : null,
      finished: job.finished ? new Date(job.finished).toISOString() : null,
      cost: typeof job.cost === 'number' ? Math.round(job.cost * 1000) / 1000 : null,
      retry_at: job.retry_at,
      waiting_for: job.waiting_for,
      waiting_for_files: job.waiting_for_files,
      waiting_for_run: job.waiting_for_run || undefined,
      escalated: job.escalated ? route?.escalateTo || undefined : undefined,
      fell_back: job.status === 'running' ? job.fell_back : undefined,
      delivered_on: job.delivered_on,
      created: job.created,
      resumes:
        job.status === 'running' && (job.resumes || job.pause_resumes)
          ? (job.resumes || 0) + (job.pause_resumes || 0)
          : undefined,
      escalated_after: job.escalated_after,
      tokens: job.tokens
        ? {
            prompt: finiteOrZero(job.tokens.prompt),
            completion: finiteOrZero(job.tokens.completion),
            cache_read: finiteOrZero(job.tokens.cache_read),
            cache_write: finiteOrZero(job.tokens.cache_write),
            reasoning: finiteOrZero(job.tokens.reasoning),
          }
        : null,
    };
    const pullTicket = base.includes('!pr');
    const entry = byIssue.get(base) || {
      key: base,
      title: String(job.event?.issue?.title || '').slice(0, 80),
      issueUrl: null,
      prUrl: null,
      runs: [],
      fixRounds: 0,
      conflictRounds: 0,
      last: 0,
    };
    if (!pullTicket) entry.issueUrl ||= webUrl(job.event?.issue?.html_url);
    entry.prUrl ||=
      webUrl(job.event?.pull_request?.html_url) || (pullTicket ? webUrl(job.event?.issue?.html_url) : null);
    if (
      FIX_ROUND_KINDS.has(run.kind) &&
      !job.round_reset &&
      !job.scopeHandback &&
      !job.escalated_after &&
      (run.started || run.status !== 'failed')
    )
      entry.fixRounds += 1;
    if (run.kind === 'conflict' && !job.round_reset && !job.escalated_after && (run.started || run.status !== 'failed'))
      entry.conflictRounds += 1;
    entry.runs.push(run);
    entry.last = Math.max(entry.last, job.finished || job.started || job.created);
    byIssue.set(base, entry);
  }
  // An issue is closed when every job of it is marked (see JobStore.markClosed): a new run on a reopened issue shows it as open again.
  const closed = closedTickets(jobs);
  // A closed ticket whose last activity is older than STATUS_HIDE_DAYS is left out of the list (its counters stay in the summary); 0 hides nothing.
  const hideBefore = config.statusHideDays > 0 && !options.all ? now - config.statusHideDays * DAY_MS : null;
  // The chain of waits behind blocked pull requests (see stuck.ts): read from the ledger, once per request.
  const behind = behindBlocked(jobs.list(), blockedTickets(jobs.stuck));
  // The same for the epics the review found open (EPIC_GAP_REPLAN): the tickets that wait behind one of them.
  const behindGaps = behindBlocked(jobs.list(), new Set(jobs.epicGaps.keys()));
  // The same for the tickets the ticket watchdog called a human for (TICKET_STALL_MINUTES): "waiting behind stalled #n".
  const behindStalled = behindBlocked(jobs.list(), stalledTickets(jobs.stalled));
  // The epics whose review is due (all sub-issues closed, no review since, see epic-sweep.ts): shown as "epic review pending", and the tickets that wait for them.
  const pending = pendingEpics(config, jobs);
  const behindPending = behindBlocked(jobs.list(), pending);
  let hidden = 0;
  const issues = [...byIssue.values()]
    .map((entry) => {
      entry.runs.sort((a, b) => b.created - a.created);
      const rounds = entry.fixRounds;
      const conflictRounds = entry.conflictRounds;
      const pr = entry.runs.find((run) => run.pr)?.pr || null;
      const issueNumber = entry.key.includes('#') ? Number(entry.key.slice(entry.key.lastIndexOf('#') + 1)) : 0;
      const chain = closed.has(entry.key) ? [] : (behind.get(entry.key) ?? []);
      const gaps = closed.has(entry.key) ? [] : (behindGaps.get(entry.key) ?? []);
      const stalled = closed.has(entry.key) ? [] : (behindStalled.get(entry.key) ?? []);
      // The last merge decision of an open pull request (the merger keeps it by "repo#<pr>"; a merged one leaves it).
      const decision =
        pr && !closed.has(entry.key)
          ? options.decisions?.get(entry.key.split(/[#!]/)[0].toLowerCase() + '#' + pr)
          : undefined;
      const epicPending =
        pending.has(entry.key) && !entry.runs.some((run) => run.status === 'running' || run.status === 'queued');
      const waitingPending = closed.has(entry.key) ? [] : (behindPending.get(entry.key) ?? []);
      const base = jobs.isDeletedInForge(entry.key)
        ? 'deleted in the forge'
        : deletedTicket(entry.runs)
          ? 'deleted'
          : closed.has(entry.key)
            ? 'closed'
            : epicPending
              ? 'epic review pending'
              : (holdState(config, jobs, entry.key, pr) ??
                stateOf(
                  entry.runs,
                  config.maxRounds,
                  rounds,
                  config.conflictRounds,
                  conflictRounds,
                  workspace?.hold ?? null,
                ));
      // A ticket that waits (for a dependency or for the files of an older ticket) behind a blocked pull request says so, instead of only "waiting".
      const state =
        chain.length && base.startsWith('waiting for')
          ? 'waiting behind stuck ' + chain.map((number) => '#' + number).join(', ')
          : stalled.length && base.startsWith('waiting for')
            ? 'waiting behind stalled ' + stalled.map((number) => '#' + number).join(', ')
            : gaps.length && base.startsWith('waiting for')
              ? 'waiting behind epic with gaps ' + gaps.map((number) => '#' + number).join(', ')
              : waitingPending.length && base.startsWith('waiting for')
                ? 'waiting behind epic review pending ' + waitingPending.map((number) => '#' + number).join(', ')
                : base;
      return {
        issue: entry.key,
        issue_url:
          entry.issueUrl ||
          (issueNumber
            ? forgeItemUrl(config, entry.key.slice(0, entry.key.lastIndexOf('#')), 'issue', issueNumber)
            : null),
        title: entry.title,
        pr,
        pr_url: entry.prUrl || (pr ? forgeItemUrl(config, entry.key.split(/[#!]/)[0], 'pr', pr) : null),
        rounds,
        state,
        state_links: issueLinksIn(config, entry.key.split(/[#!]/)[0] as string, state),
        blocked_by_stuck: chain,
        blocked_by_epic_gaps: gaps,
        ...(decision ? { merge_decision: { reason: decision.reason, at: new Date(decision.at).toISOString() } } : {}),
        ...(closed.has(entry.key) ? { closed: true as const } : {}),
        runs: entry.runs.map(({ created: _created, infra_wait: _infraWait, ...run }) => run),
        usage: issueUsage(entry.runs.filter((run) => run.status !== 'dry')),
        last: entry.last,
      };
    })
    .filter((issue) => {
      if (!(hideBefore !== null && issue.closed && issue.last < hideBefore)) return true;
      hidden += 1;
      return false;
    })
    .map(({ last: _last, ...issue }) => issue);
  issues.sort((a, b) => (b.runs[0]?.started || '').localeCompare(a.runs[0]?.started || ''));
  const running = jobs.list('running').length;
  // A dry run starts nothing: its would-be jobs say nothing about merges or cost.
  const all = jobs.list().filter((job) => job.status !== 'dry');
  const week = summarize(config, all, jobs.merges, 7, now);
  const month = summarize(config, all, jobs.merges, 30, now);
  const tierWeek = tierStats(config, all, 7, now);
  const tierMonth = tierStats(config, all, 30, now);
  const tokensWeek = tokenStats(config, all, 7, now);
  const emptyTier = (): TierStats => ({
    started: 0,
    finished: 0,
    failed: Object.fromEntries(FAIL_REASONS.map((reason) => [reason, 0])),
    split: 0,
    fell_back: 0,
    escalated: 0,
    worker_runs_finished: 0,
    worker_runs_merged: 0,
    merged_share: null,
  });
  return {
    generated: new Date(now).toISOString(),
    dry_run: config.dryRun
      ? {
          repositories: config.dryRunRepos.size ? [...config.dryRunRepos] : 'all',
          would_write: dry?.writes.slice(-50) || [],
        }
      : null,
    notify: {
      channels: notifyChannels(config.notify),
      immediate: config.notify.immediate,
      digest: config.notify.digest,
    },
    limits: {
      running,
      max_concurrent: runtimeLimits.effective.max_concurrent,
      max_rounds: config.maxRounds,
      max_runs_per_hour: runtimeLimits.effective.max_runs_per_hour,
    },
    clone_breaker: breakerStatus(new CloneBreaker(jobs, () => now).snapshot()),
    provider_breakers: Object.fromEntries(
      [...new Set([...config.routes.values()].map(({ tier }) => tier))]
        .sort()
        .map((tier) => [tier, breakerStatus(new ProviderBreaker(jobs, () => now).snapshot(tier))]),
    ),
    summary: Object.fromEntries(
      Object.keys(month)
        .sort()
        .map((repo) => [
          repo,
          {
            last_7_days: week[repo],
            last_30_days: month[repo],
            tiers: Object.fromEntries(
              Object.keys(tierMonth[repo] || {})
                .sort()
                .map((tier) => [
                  tier,
                  {
                    last_7_days: tierWeek[repo]?.[tier] || emptyTier(),
                    last_30_days: tierMonth[repo][tier],
                    tokens: tokensWeek[repo]?.[tier] || emptyTokens(),
                  },
                ]),
            ),
          },
        ]),
    ),
    issues,
    expensive: expensiveIssues(issues),
    hidden,
    control: { scopes: controlSnapshot(jobs), ...(config.controlToken ? { runtime_limits: runtimeLimits } : {}) },
    waiting_for_human: humanWaitRows(config, jobs, waiting),
    workspace,
    factory: buildFactory(config, jobs, issues, closed, options.preflight ?? null),
    ...(options.idle
      ? {
          idle: {
            since: new Date(options.idle.since).toISOString(),
            reasons: options.idle.reasons,
            quota_tiers: options.idle.tiers,
            cycles: options.idle.cycles,
          },
        }
      : {}),
  };
}

const escape = (value: unknown): string =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string,
  );

const duration = (seconds: number | null): string =>
  seconds === null
    ? '-'
    : seconds < 5400
      ? Math.round(seconds / 60) + ' min'
      : seconds < 172800
        ? Math.round(seconds / 360) / 10 + ' h'
        : Math.round(seconds / 8640) / 10 + ' d';

// Per repository and window: tickets merged (without a human), reverted merges, blocked, split; median and p90 time to merge; rounds, retries, cost.
function renderSummary(status: Status): string {
  const rows = Object.entries(status.summary).flatMap(([repo, windows]) =>
    [
      ['last 7 days', windows.last_7_days],
      ['last 30 days', windows.last_30_days],
    ].map(([name, s]) => {
      const sum = s as Summary;
      const reverted =
        sum.revert_rate.ratio === null
          ? '-'
          : sum.revert_rate.reverted +
            ' of ' +
            sum.revert_rate.merges +
            ' (' +
            Math.round(sum.revert_rate.ratio * 1000) / 10 +
            ' %)' +
            (sum.revert_rate.needed_human ? ', ' + sum.revert_rate.needed_human + ' needed a human' : '');
      return (
        '<tr><td>' +
        escape(repo) +
        '</td><td>' +
        name +
        '</td><td>' +
        sum.merged +
        ' (' +
        sum.merged_without_human +
        ')</td><td>' +
        reverted +
        '</td><td>' +
        sum.blocked +
        '</td><td>' +
        sum.split +
        '</td><td>' +
        duration(sum.merge_seconds.median) +
        ' / ' +
        duration(sum.merge_seconds.p90) +
        '</td><td>' +
        (sum.rounds_per_merged ?? '-') +
        '</td><td>' +
        sum.rounds_without_commit +
        '</td><td>' +
        sum.review_retries +
        ' / ' +
        sum.error_retries +
        '</td><td>' +
        sum.infra_failures +
        '</td><td>$' +
        sum.cost.toFixed(2) +
        '</td></tr>'
      );
    }),
  );
  return (
    '<table><tr><th>Repository</th><th>Window</th><th>Merged (no human)</th><th>Reverted merges</th><th>Blocked</th><th>Split</th><th>Median / p90 to merge</th><th>Rounds per merged</th><th>Rounds without commit</th><th>Review / error retries</th><th>Infrastructure failures</th><th>Cost</th></tr>\n' +
    rows.join('\n') +
    '</table>'
  );
}

// Per repository, tier and window: runs started and finished, the failed ones by reason, split tickets, fallback and escalated runs, and the share
// of finished worker runs that led to a merged pull request.
function renderTiers(status: Status): string {
  const rows = Object.entries(status.summary).flatMap(([repo, entry]) =>
    Object.entries(entry.tiers || {}).flatMap(([tier, windows]) =>
      [
        ['last 7 days', windows.last_7_days],
        ['last 30 days', windows.last_30_days],
      ].map(([name, s]) => {
        const t = s as TierStats;
        return (
          '<tr><td>' +
          escape(repo) +
          '</td><td>' +
          escape(tier) +
          '</td><td>' +
          name +
          '</td><td>' +
          t.started +
          '</td><td>' +
          t.finished +
          '</td>' +
          FAIL_REASONS.map((reason) => '<td>' + t.failed[reason] + '</td>').join('') +
          '<td>' +
          t.split +
          '</td><td>' +
          t.fell_back +
          '</td><td>' +
          t.escalated +
          '</td><td>' +
          (t.merged_share === null
            ? '-'
            : Math.round(t.merged_share * 100) + '% (' + t.worker_runs_merged + '/' + t.worker_runs_finished + ')') +
          '</td></tr>'
        );
      }),
    ),
  );
  if (!rows.length) return '';
  return (
    '<h2>Runs per tier</h2><table><tr><th>Repository</th><th>Tier</th><th>Window</th><th>Started</th><th>Finished</th>' +
    FAIL_REASONS.map((reason) => '<th>' + reason + '</th>').join('') +
    '<th>Split</th><th>Fallback</th><th>Escalated</th><th>Workers merged</th></tr>\n' +
    rows.join('\n') +
    '</table>'
  );
}

// The end-to-end suite, only when it is on: what it runs against, whether it runs now, and the result of each scenario in the last run.
function renderE2e(status: Status): string {
  const e = status.e2e;
  if (!e) return '';
  const running = e.running
    ? ' A run (' + escape(e.running.trigger) + ') is going since ' + escape(e.running.since) + '.'
    : '';
  const last = e.last
    ? '<ul>' +
      (e.last.error ? '<li>' + escape(e.last.error) + '</li>' : '') +
      e.last.results
        .map(
          (result) =>
            '<li>' +
            (result.ok === null ? '<strong>inconclusive</strong>' : result.ok ? 'ok' : '<strong>failed</strong>') +
            ': ' +
            escape(result.scenario) +
            (result.reason ? ' (' + escape(result.reason) + ')' : '') +
            (result.cleanup === 'failed' ? ' <strong>cleanup failed</strong>: ' + escape(result.cleanup_reason) : '') +
            '</li>',
        )
        .join('') +
      '</ul>'
    : '<p>No run yet.</p>';
  return (
    '<h2>End-to-end</h2><p>Test repository ' +
    escape(e.repository) +
    ', version ' +
    escape(e.version) +
    ', scenarios ' +
    escape(e.scenarios.join(', ')) +
    '.' +
    running +
    '</p>' +
    (e.interrupted
      ? '<p>Interrupted suite: version ' +
        escape(e.interrupted.version) +
        ', trigger ' +
        escape(e.interrupted.trigger) +
        ', scenario ' +
        escape(e.interrupted.scenario ?? 'not started') +
        ', recovered at ' +
        escape(e.interrupted.at) +
        '.</p>'
      : '') +
    last
  );
}

// One line on the workspace cleanup, only when it is on: the last pass, what it cleaned, the disk and a hold for low disk space.
function renderWorkspace(status: Status): string {
  const w = status.workspace;
  if (!w) return '';
  const disk = w.used_percent === null ? 'disk usage unknown' : w.used_percent + ' % used, ' + w.free_gb + ' GB free';
  return (
    '<p>Workspace' +
    (w.dry ? ' (cleanup dry run)' : '') +
    ': last cleanup ' +
    escape(w.last_pass || 'not yet') +
    ', ' +
    w.cleaned_last_pass +
    ' directories cleaned in it, ' +
    escape(disk) +
    (w.hold ? '. <strong>' + escape(w.hold) + ': no new run starts</strong>' : '') +
    '.</p>'
  );
}

// A link to a forge item (same window and rel as the dashboard's), or the escaped text without an address.
const linkTo = (url: string | null | undefined, text: string): string =>
  url
    ? '<a href="' + escape(url) + '" target="_blank" rel="noopener noreferrer">' + escape(text) + '</a>'
    : escape(text);

// Escaped text whose '#n' numbers become links when `links` has their address (keyed by the number, see forge-links.ts).
const linkedText = (text: string, links: Record<string, string> = {}): string =>
  text
    .split(/(#\d+\b)/)
    .map((part) => {
      const match = /^#(\d+)$/.exec(part);
      return match && links[match[1] as string] ? linkTo(links[match[1] as string], part) : escape(part);
    })
    .join('');

// The clone breaker for people: what it holds, when the trial may start or runs out, and that only a checkout closes it.
function renderCloneBreaker(status: Status): string {
  const breaker = status.clone_breaker;
  const head = '<h2>Clone breaker</h2>';
  if (breaker.state === 'closed')
    return (
      head +
      '<p><strong>Recovered.</strong> New starts run normally. Only positive checkout evidence from a half-open trial closes the breaker; a timeout never resets it.</p>'
    );
  if (breaker.state === 'open')
    return (
      head +
      '<p><strong>Held since ' +
      escape(breaker.since) +
      '.</strong> New starts wait until ' +
      escape(breaker.retry_at) +
      '; then one half-open trial may start. A failed or inconclusive trial holds them again for ten minutes, and only a successful checkout closes the breaker.</p>'
    );
  return (
    head +
    '<p><strong>Half-open.</strong> ' +
    (breaker.trial_until
      ? 'One trial is running; it may still show a checkout until ' +
        escape(breaker.trial_until) +
        '. Without that evidence the breaker reopens for ten minutes.'
      : 'The hold has passed, so the next start claims the single trial. Only a successful checkout closes the breaker; time alone does not.') +
    '</p>'
  );
}

export function renderStatus(status: Status): string {
  const line = (issue: Status['issues'][number]) =>
    '<tr><td>' +
    linkTo(issue.issue_url, issue.issue) +
    '</td><td>' +
    escape(issue.title) +
    '</td><td>' +
    (issue.pr ? linkTo(issue.pr_url, '#' + issue.pr) : '') +
    '</td><td>' +
    linkedText(issue.state, issue.state_links) +
    (issue.merge_decision ? ' (not merged: ' + escape(issue.merge_decision.reason) + ')' : '') +
    '</td><td>' +
    issue.rounds +
    '/' +
    status.limits.max_rounds +
    '</td><td>' +
    escape(issue.runs.map((run) => run.label + ':' + run.status).join(', ')) +
    '</td></tr>';
  const head = '<table><tr><th>Issue</th><th>Title</th><th>PR</th><th>State</th><th>Rounds</th><th>Runs</th></tr>\n';
  const closedIssues = status.issues.filter((issue) => issue.closed);
  const closedSection = closedIssues.length
    ? '<details><summary>Closed (' +
      closedIssues.length +
      ')</summary>' +
      head +
      closedIssues.map(line).join('\n') +
      '</table></details>'
    : '';
  const rows = status.issues
    .filter((issue) => !issue.closed)
    .map(line)
    .join('\n');
  const hiddenNote = status.hidden
    ? '<p><a href="?all=1">' + status.hidden + ' older closed ticket(s) hidden: show all</a></p>'
    : '';
  const waiting = status.waiting_for_human.length
    ? '<h2>Waiting for a human</h2><ul>' +
      status.waiting_for_human
        .map(
          (entry) =>
            '<li>' +
            escape(entry.repository) +
            (entry.pr ? ' ' + linkTo(entry.pr_url, '#' + entry.pr) : '') +
            ' (' +
            linkTo(entry.issue_url, 'issue #' + entry.issue) +
            '): waiting for a human since ' +
            escape(entry.since) +
            (entry.reason === 'operator_question'
              ? ' (' +
                Math.max(0, Math.round((Date.parse(status.generated) - Date.parse(entry.since)) / 60000)) +
                ' min)'
              : '') +
            ', ' +
            linkedText(
              entry.reason === 'plan_question'
                ? 'Planner is waiting for your answer'
                : entry.reason === 'operator_question'
                  ? 'Agent is waiting for your answer'
                  : entry.reason,
              entry.reason_links,
            ) +
            '</li>',
        )
        .join('') +
      '</ul>'
    : '';
  const banner = status.dry_run
    ? '<p style="background:#fd0;color:#000;padding:.6rem;font-weight:bold">DRY RUN (' +
      (status.dry_run.repositories === 'all' ? 'all repositories' : escape(status.dry_run.repositories.join(', '))) +
      '): nothing is written to Forgejo or OpenHands, runs are only judged. Would-be writes: <a href="/status.json">JSON</a>.</p>'
    : '';
  return (
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="30"><title>ForgeHands status</title>' +
    '<style>body{font:14px system-ui;margin:1.5rem}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #8884;padding:.4rem .6rem;text-align:left;vertical-align:top}</style>' +
    '<h1>ForgeHands</h1>' +
    banner +
    renderCloneBreaker(status) +
    '<p>' +
    status.limits.running +
    ' of ' +
    status.limits.max_concurrent +
    ' runs active, generated ' +
    escape(status.generated) +
    '. <a href="/status.json">JSON</a></p>' +
    '<h2>Dispatch control</h2><table><tr><th>Scope</th><th>State</th><th>Active runs</th><th>Since</th><th>Actor</th><th>Reason</th></tr>' +
    status.control.scopes
      .map(
        ({ scope, state, active_runs, since, actor, reason }) =>
          '<tr>' +
          [scope, state, active_runs, since, actor, reason].map((cell) => '<td>' + escape(cell) + '</td>').join('') +
          '</tr>',
      )
      .join('') +
    '</table>' +
    renderWorkspace(status) +
    waiting +
    renderE2e(status) +
    renderSummary(status) +
    renderTiers(status) +
    '<h2>Tickets</h2>' +
    head +
    rows +
    '</table>' +
    closedSection +
    hiddenNote
  );
}
