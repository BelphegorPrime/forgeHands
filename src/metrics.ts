// Prometheus metrics, written by hand (text format 0.0.4, no dependency). Counters and histograms live in memory and start at zero with the
// process (Prometheus copes with that); the gauges are read from the ledger when /metrics is asked for (see gaugeSamples).
// Callers use one-liners: metrics.inc('forgehands_merges_total', { repository }). Label values are limited to known sets (a repository of
// ALLOWED_REPOS, a route kind, a tier, a fixed reason) and never carry issue or pull request numbers, so the number of series stays bounded.

import { attemptKindMetrics } from './agent/attempt-analytics.ts';
import { CloneBreaker } from './agent/clone-breaker.ts';
import { controlSnapshot } from './agent/control.ts';
import { revertRate } from './agent/revert-rate.ts';
import { decisionGauges } from './server/decision-inbox.ts';
import type { JobLedger } from './store/jobs.ts';
import type { BreakerState, DirectConfig, IdleState } from './types.ts';

type Labels = Record<string, string>;
interface Sample {
  name: string;
  labels: Labels;
  value: number;
}

const COUNTERS: Record<string, string> = {
  forgehands_webhook_deliveries_total:
    'Webhook deliveries by Forgejo event and result (accepted, ignored, duplicate, rejected_signature, failed).',
  forgehands_runs_started_total: 'Agent runs started, by route kind.',
  forgehands_openhands_start_requests_total:
    'OpenHands conversation creation requests by route kind and outcome (confirmed, client_error, unconfirmed).',
  forgehands_rounds_without_commit_total:
    'Follow-up attempts that finished with the same pull request head, by repository.',
  forgehands_runs_finished_total:
    'Agent runs that ended, by route kind and end state (finished, error, stuck, paused, deleted, timeout).',
  forgehands_merges_total: 'Pull requests merged by ForgeHands, by repository.',
  forgehands_merge_refusals_total:
    'Merges ForgeHands did not do, by reason (protected_paths, no_valid_review, ci_not_green, not_mergeable, blocked, held_label, merge_failed).',
  forgehands_merge_decisions_total:
    'Decisions on pull requests with an approval signal (label ai:approved, a review, a finished review run, the review sweep), by result (merged, not_merged) and reason (the reason of a refusal, or merged).',
  forgehands_blocks_total: 'Tickets handed to a human, by reason.',
  forgehands_infra_failures_total:
    'Runs and checks that failed because of the environment and not the code, by kind (provider, clone, ci). They cost no round, no review retry and no escalation step.',
  forgehands_error_retries_total: 'Runs started again after they ended in an error.',
  forgehands_inherited_dependencies_total: `Dependencies a planner run's sub-issues inherited from the planned ticket (added by ForgeHands after the run).`,
  forgehands_provider_fallbacks_total:
    'Runs started again on the fallback route because the provider of their own tier failed.',
  forgehands_branch_updates_total: 'Pull request branches brought up to date with the default branch.',
  forgehands_branch_conflicts_total: 'Pull request branches that conflicted with the default branch.',
  forgehands_openhands_api_errors_total: 'Failed OpenHands API calls, by class (network, 4xx, 5xx).',
  forgehands_forgejo_api_errors_total: 'Failed Forgejo API calls, by class (network, 4xx, 5xx).',
  forgehands_escalated_rounds_total: 'Follow-up rounds sent to the stronger profile of an escalate_to route.',
  forgehands_tier_runs_total:
    'Agent runs that ended, by repository, the tier they really ran on (after fallback and escalation) and result (finished, max_iterations, error, stuck, timeout, no_delivery, other).',
  forgehands_reminders_total: 'Reminders to the human about a pull request that waits for him.',
  forgehands_workspace_cleaned_total:
    'Clone directories of the workspace deleted by the cleanup (WORKSPACE_CLEANUP_DIR).',
  forgehands_notifications_total:
    'Notifications to the human by channel, kind (handover, blocked, conflict, failed, reminder, digest, disk_full, idle) and result (sent, failed, dry).',
  forgehands_dry_run_writes_total: 'Writes that a dry run only logged (DRY_RUN).',
  forgehands_revert_retries_total:
    'Tickets started again after their change was reverted for turning the default branch red (REVERT_RETRIES).',
  forgehands_review_sweep_starts_total:
    'Reviews started by the review sweep for a head that had none in the ledger (REVIEW_SWEEP_MINUTES).',
  forgehands_orphan_sweep_actions_total:
    'Successful orphan pull request recovery actions in the review sweep, by action (review, changes, conflict, branch_update, handover).',
  forgehands_epic_sweep_starts_total:
    'Epic reviews (epic_done) started by the epic sweep (REVIEW_SWEEP_MINUTES) because every sub-issue of an open epic was closed and no epic review had run since, once per default-branch head.',
  forgehands_conversations_deleted_total:
    'Conversations deleted in OpenHands after DELETE_AFTER_DAYS (the ledger keeps the runs).',
  forgehands_comment_restarts_total:
    'Runs started again because HUMAN_LOGIN commented on the issue of a failed or handed-over run (COMMENT_RESTARTS).',
  forgehands_planner_outcomes_total:
    'Planner completions with an open dependency (split), a queued retry (retry), or a question for the operator (question).',
  forgehands_plan_answer_restarts_total:
    'Planners started again because HUMAN_LOGIN answered a plan that finished without sub-issues (PLAN_ANSWER_RESTARTS).',
  forgehands_resumes_total:
    'Runs that ended stuck, timed out or paused and were continued on their own conversation, by route kind and the state they stopped in (RESUME_ATTEMPTS, PAUSE_RESUMES).',
  forgehands_ledger_sync_closed_total:
    'Tickets the ledger sync (LEDGER_SYNC_HOURS) found closed or merged in the forge and marked closed on the status page.',
  forgehands_tokens_total:
    'Tokens of the agent runs, added up when the run ended, by repository, the tier it really ran on, route kind and type (prompt, completion, cache_read, reasoning).',
  forgehands_wait_cycles_broken_total:
    'Same-files waits not taken, or dropped, because the older ticket already waits for this one (a cycle of waits).',
  forgehands_deleted_tickets_total:
    'Tickets or pull requests found deleted in the forge (a 404 on their own read); their waiting and queued jobs are dropped.',
  forgehands_nudges_total:
    'Worker runs that used much of their iteration limit without a pushed branch and were told to stop exploring and push (NUDGE_AT_PERCENT), by route kind.',
  forgehands_split_refused_total: 'Automatic exhaustion splits refused because the configured depth cap was reached.',
  forgehands_failure_escalations_total:
    'Runs that ended stuck, timed out or out of iterations (rounds), or finished twice without a delivery (issues), and started once more on the profile of their escalate_to route (FAILURE_ESCALATE).',
  forgehands_handbacks_total:
    'Worker runs on an issue that handed the ticket back by a comment instead of a pull request (see agent/handback.ts), by what ForgeHands did: retry (nothing pushed, run once more), escalate (blocker, run on escalate_to), planner (back to SPLIT_LABEL), blocked (a human, no planner).',
  forgehands_stuck_pr_blocks_total:
    'Agent pull requests the stuck-PR watchdog blocked for a human, by reason (stuck_rounds, stuck_verdict; STUCK_PR_MINUTES).',
  forgehands_stalled_ticket_actions_total:
    'Open tickets the ticket watchdog found stalled (TICKET_STALL_MINUTES: the last run ended without a pull request or a comment), by action: restart (started once more, on escalate_to when the route has one) or human (NEEDS_HUMAN_LABEL set after NEEDS_HUMAN_RUNS runs in a row without a delivery).',
  forgehands_epic_gaps_total:
    'Epics the epic review found still open, by action: replanned (sent back to the planner up to EPIC_GAP_REPLAN times, with further replans only when gaps shrink), rereviewed (the planner created no sub-issues and all were closed: the epic review started once more), handed (the human was called after the review) or handed_no_plan (the human was called at once: the planner created no sub-issues and some were open, or the re-review did not decide in EPIC_GAP_STALL_MINUTES).',
  forgehands_merges_reverted_total:
    'Merges ForgeHands made whose revert pull request was merged, by repository (counted once per merge).',
  forgehands_reverts_needing_human_total:
    'Merges after which a red default branch needed a human (no revert route, a revert that went red, a ticket blocked after its revert), by repository.',
  forgehands_comment_ignored_total:
    'Answers of HUMAN_LOGIN to a planner that started nothing, by reason (has_sub_issues, not_open, label_gone, plan_stopped, links_unknown, issue_unreadable, plan_answers_used_up).' +
    ' Manual Epic review refusals: epic_review_not_human or epic_review_sender_not_allowed.',
  forgehands_preflight_total:
    'Worker tickets checked by the ticket pre-flight (TICKET_PREFLIGHT), by result (ok, rejected, advised, skipped) and rule (1 to 7 for a rejection or an advisory finding, none otherwise); a rejection counts once per blocking rule it breaks (rules 1, 5, 6 and 7 are scope or size findings and always reject; TICKET_PREFLIGHT_BLOCK lists the other rules that reject), an advised finding once per advisory rule, a skip is a ticket worked on before or with an open pull request.',
  forgehands_provider_breaker_transitions_total: 'Durable per-tier provider breaker state transitions.',
  forgehands_clone_breaker_transitions_total:
    'Transitions of the clone breaker, by the state before and after (closed, open, half_open).',
  forgehands_scope_requests_total:
    'Committed transitions of a ticket file-scope request, by outcome: requested (recorded, a planner may take it), extended (the scope was widened and the worker restarted), blocked (handed to a human). A repeated report or a replay counts nothing.',
};
const GAUGES: Record<string, string> = {
  forgehands_npm_artifact_journal_available:
    'Whether the explicitly enrolled npm verification status journal can be read.',
  forgehands_npm_artifact_releases: 'Latest observed npm verification outcomes per distinct release proof, by result.',
  forgehands_control_state: 'Dispatch state by scope (0 running, 1 draining, 2 drained, 3 paused).',
  forgehands_jobs: 'Jobs in the ledger (it keeps 30 days), by status and route kind.',
  forgehands_jobs_waiting: 'Jobs that wait for a dependency or for a running agent to finish.',
  forgehands_decision_inbox_pending: 'Decisions of the inbox that wait for an answer (0 while DECISION_INBOX is off).',
  forgehands_decision_inbox_oldest_pending_age_seconds:
    'Age in seconds of the oldest pending decision of the inbox (0 when none).',
  forgehands_queued_jobs: 'Jobs waiting for a free slot, by repository.',
  forgehands_workspace_disk_used_percent:
    'Used share of the filesystem of WORKSPACE_CLEANUP_DIR, in percent (absent while the cleanup is off).',
  forgehands_workspace_disk_free_bytes:
    'Bytes available to ForgeHands on the filesystem of WORKSPACE_CLEANUP_DIR (absent while the cleanup is off).',
  forgehands_tier_cooldown_active: '1 while the model of a tier is out of quota and no run of it starts, by tier.',
  forgehands_idle_jobs:
    'Queued and waiting jobs by what holds them back now (dependencies, files, quota, disk, hourly, concurrency, clone_breaker, control, cycle, stuck); 0 while nothing waits.',
  forgehands_stuck_pull_requests:
    'Agent pull requests blocked for a human (BLOCKED_LABEL) that tickets may wait behind, from the ledger at the scrape.',
  forgehands_stalled_tickets:
    'Open tickets the ticket watchdog called a human for (BLOCKED_LABEL, reason stalled_ticket) that tickets may wait behind, from the ledger at the scrape.',
  forgehands_clone_breaker_state:
    'The global clone breaker at the scrape: 0 closed, 1 half open (one trial may start), 2 open (new starts are held).',
  forgehands_merges_reverted_ratio:
    'Share (0 to 1) of the merges ForgeHands made in the last 30 days whose revert was merged, by repository; absent without merges in the window.',
  forgehands_attempt_samples:
    'Terminal agent attempts in the last 30 days by configured route kind, from the ledger at the scrape.',
  forgehands_attempt_success_ratio:
    'Share (0 to 1) of the terminal attempts of a route kind whose terminal reason is finished; absent without terminal attempts.',
  forgehands_attempt_known_cost_ratio:
    'Share (0 to 1) of the terminal attempts of a route kind that reported a cost amount; absent without terminal attempts.',
  forgehands_attempt_wall_seconds:
    'Wall time in seconds from start to end of the terminal attempts of a route kind, at quantile 0.5 or 0.95; absent without a latency sample.',
};
// The reasons of forgehands_idle_jobs (`could_start` is not one: it is a job that should have started).
const IDLE_REASONS = [
  'dependencies',
  'files',
  'quota',
  'disk',
  'hourly',
  'concurrency',
  'clone_breaker',
  'control',
  'cycle',
  'stuck',
  'profile',
] as const;
const CLONE_BREAKER_VALUES: Record<BreakerState, number> = { closed: 0, half_open: 1, open: 2 };
const HISTOGRAM = {
  name: 'forgehands_run_duration_seconds',
  help: 'Time from the start to the end of an agent run, by route kind.',
  buckets: [30, 60, 120, 300, 600, 1200, 1800, 3600, 7200, 14400],
};

export const WEBHOOK_EVENTS = [
  'issues',
  'issue_label',
  'issue_comment',
  'pull_request',
  'push',
  'action_run_failure',
  'action_run_success',
  'workflow_run',
  'pull_request_approved',
  'pull_request_rejected',
  'pull_request_review_approved',
  'pull_request_review_rejected',
  'pull_request_review_comment',
  'Issue Hook',
  'Merge Request Hook',
  'Pipeline Hook',
  'Push Hook',
];
const STATUSES = ['waiting', 'queued', 'running', 'done', 'failed', 'deleted'];
const KINDS = [
  'issue',
  'pull_request',
  'ci_failure',
  'ci_success',
  'epic_done',
  'conflict',
  'sensitive_review',
  'main_red',
];
// The states the ledger accepts (src/store/jobs.ts keeps the same list): both labels of the transition counter are bounded to them.
export const CLONE_BREAKER_STATES: readonly BreakerState[] = ['closed', 'open', 'half_open'];

const escapeLabel = (value: string): string => value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const escapeHelp = (value: string): string => value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
const series = (name: string, labels: Labels): string => {
  const pairs = Object.entries(labels)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, value]) => key + '="' + escapeLabel(String(value)) + '"');
  return name + (pairs.length ? '{' + pairs.join(',') + '}' : '');
};
const number = (value: number): string =>
  Number.isInteger(value) ? String(value) : String(Math.round(value * 1e6) / 1e6);

// A label value outside the known set becomes `other`, so that nothing a caller or a sender controls makes new series.
export const known = (value: unknown, set: Iterable<string>, fallback = 'other'): string =>
  [...set].includes(String(value)) ? String(value) : fallback;

class Metrics {
  counters = new Map<string, number>(); // series -> value
  // series -> metric name and labels, so that the status page can read the counters without parsing the text format.
  private meta = new Map<string, { name: string; labels: Labels }>();
  // When the counters started (the process start; a reset does not move it).
  readonly startedAt = new Date().toISOString();
  buckets = new Map<string, { counts: number[]; sum: number; count: number; labels: Labels }>();

  inc(name: string, labels: Labels = {}, by = 1): void {
    const key = series(name, labels);
    this.counters.set(key, (this.counters.get(key) || 0) + by);
    if (!this.meta.has(key)) this.meta.set(key, { name, labels });
  }
  // Every series of a counter with its labels and value (for /status.json; the same numbers as /metrics).
  read(name: string): { labels: Labels; value: number }[] {
    return [...this.counters].flatMap(([key, value]) => {
      const entry = this.meta.get(key);
      return entry && entry.name === name ? [{ labels: entry.labels, value }] : [];
    });
  }
  // Counts a merge refusal and passes the reason on: `return metrics.refused('ci_not_green')`.
  refused(reason: string): string {
    this.inc('forgehands_merge_refusals_total', { reason });
    return reason;
  }
  // A failed call to OpenHands or Forgejo: no status means the request itself failed (network, timeout). 404 of OpenHands is not counted:
  // a deleted conversation is an ordinary answer.
  apiError(service: 'openhands' | 'forgejo', status: number | null): void {
    if (service === 'openhands' && status === 404) return;
    this.inc('forgehands_' + service + '_api_errors_total', {
      class: status === null ? 'network' : status >= 500 ? '5xx' : '4xx',
    });
  }
  observe(labels: Labels, seconds: number): void {
    const key = series(HISTOGRAM.name, labels);
    const entry = this.buckets.get(key) || { counts: HISTOGRAM.buckets.map(() => 0), sum: 0, count: 0, labels };
    HISTOGRAM.buckets.forEach((limit, i) => {
      if (seconds <= limit) entry.counts[i] += 1;
    });
    entry.sum += seconds;
    entry.count += 1;
    this.buckets.set(key, entry);
  }
  reset(): void {
    this.counters.clear();
    this.meta.clear();
    this.buckets.clear();
  }

  // The whole page: HELP and TYPE of every metric (also those without a sample yet), the counters, the histogram, then the given gauges.
  render(gauges: Sample[] = []): string {
    const lines: string[] = [];
    const head = (name: string, help: string, type: string) =>
      lines.push('# HELP ' + name + ' ' + escapeHelp(help), '# TYPE ' + name + ' ' + type);
    for (const [name, help] of Object.entries(COUNTERS)) {
      head(name, help, 'counter');
      const mine = [...this.counters]
        .filter(([key]) => key === name || key.startsWith(name + '{'))
        .sort(([a], [b]) => (a < b ? -1 : 1));
      if (!mine.length && !Object.hasOwn(LABELLED, name)) lines.push(name + ' 0');
      for (const [key, value] of mine) lines.push(key + ' ' + number(value));
    }
    head(HISTOGRAM.name, HISTOGRAM.help, 'histogram');
    for (const [, entry] of [...this.buckets].sort(([a], [b]) => (a < b ? -1 : 1))) {
      HISTOGRAM.buckets.forEach((limit, i) =>
        lines.push(series(HISTOGRAM.name + '_bucket', { ...entry.labels, le: String(limit) }) + ' ' + entry.counts[i]),
      );
      lines.push(series(HISTOGRAM.name + '_bucket', { ...entry.labels, le: '+Inf' }) + ' ' + entry.count);
      lines.push(series(HISTOGRAM.name + '_sum', entry.labels) + ' ' + number(entry.sum));
      lines.push(series(HISTOGRAM.name + '_count', entry.labels) + ' ' + entry.count);
    }
    for (const [name, help] of Object.entries(GAUGES)) {
      head(name, help, 'gauge');
      for (const sample of gauges.filter((entry) => entry.name === name))
        lines.push(series(name, sample.labels) + ' ' + number(sample.value));
    }
    return lines.join('\n') + '\n';
  }
}
// Counters that always carry labels: without a sample they show no line (a bare `name 0` would be a series of its own).
const LABELLED: Record<string, true> = Object.fromEntries(
  [
    'forgehands_webhook_deliveries_total',
    'forgehands_runs_started_total',
    'forgehands_openhands_start_requests_total',
    'forgehands_runs_finished_total',
    'forgehands_rounds_without_commit_total',
    'forgehands_merges_total',
    'forgehands_merge_refusals_total',
    'forgehands_merge_decisions_total',
    'forgehands_blocks_total',
    'forgehands_tier_runs_total',
    'forgehands_openhands_api_errors_total',
    'forgehands_forgejo_api_errors_total',
    'forgehands_infra_failures_total',
    'forgehands_notifications_total',
    'forgehands_resumes_total',
    'forgehands_nudges_total',
    'forgehands_handbacks_total',
    'forgehands_tokens_total',
    'forgehands_planner_outcomes_total',
    'forgehands_orphan_sweep_actions_total',
    'forgehands_stuck_pr_blocks_total',
    'forgehands_epic_gaps_total',
    'forgehands_stalled_ticket_actions_total',
    'forgehands_merges_reverted_total',
    'forgehands_reverts_needing_human_total',
    'forgehands_comment_ignored_total',
    'forgehands_preflight_total',
    'forgehands_provider_breaker_transitions_total',
    'forgehands_clone_breaker_transitions_total',
    'forgehands_scope_requests_total',
  ].map((name) => [name, true]),
);

export const metrics = new Metrics();

// The gauges, read from the ledger and the dispatcher's quota holds at the moment of the scrape. `disk` is the workspace's last reading
// (null while the cleanup is off, then no disk gauge is written).
export function gaugeSamples(
  config: DirectConfig,
  jobs: JobLedger,
  cooldowns: Map<string, number>,
  now: number,
  disk: { usedPercent: number | null; freeBytes: number | null } | null = null,
  idle: IdleState | null = null,
): Sample[] {
  const samples: Sample[] = [];
  const states = { running: 0, draining: 1, drained: 2, paused: 3 };
  for (const { scope, state } of controlSnapshot(jobs))
    samples.push({ name: 'forgehands_control_state', labels: { scope }, value: states[state] });
  if (disk && disk.usedPercent !== null)
    samples.push({ name: 'forgehands_workspace_disk_used_percent', labels: {}, value: disk.usedPercent });
  if (disk && disk.freeBytes !== null)
    samples.push({ name: 'forgehands_workspace_disk_free_bytes', labels: {}, value: disk.freeBytes });
  const all = jobs.list();
  const kindOf = (label: string): string => config.routes.get(label)?.kind || 'issue';
  for (const status of STATUSES) {
    for (const kind of KINDS)
      samples.push({
        name: 'forgehands_jobs',
        labels: { status, kind },
        value: all.filter((job) => job.status === status && kindOf(job.label) === kind).length,
      });
  }
  const decisions = decisionGauges(config, jobs.listDecisions(), now);
  samples.push({ name: 'forgehands_decision_inbox_pending', labels: {}, value: decisions.pending });
  samples.push({
    name: 'forgehands_decision_inbox_oldest_pending_age_seconds',
    labels: {},
    value: decisions.oldestAgeSeconds,
  });
  samples.push({
    name: 'forgehands_jobs_waiting',
    labels: {},
    value: all.filter((job) => job.status === 'waiting').length,
  });
  for (const repo of [...config.allowedRepos].sort()) {
    samples.push({
      name: 'forgehands_queued_jobs',
      labels: { repository: repo },
      value: all.filter(
        (job) => job.status === 'queued' && String(job.event?.repository?.full_name).toLowerCase() === repo,
      ).length,
    });
  }
  for (const reason of IDLE_REASONS)
    samples.push({ name: 'forgehands_idle_jobs', labels: { reason }, value: idle?.reasons[reason] ?? 0 });
  samples.push({
    name: 'forgehands_stuck_pull_requests',
    labels: {},
    value: [...jobs.stuck.values()].filter((record) => record.blocked).length,
  });
  samples.push({
    name: 'forgehands_stalled_tickets',
    labels: {},
    value: [...jobs.stalled.values()].filter((record) => record.human).length,
  });
  samples.push({
    name: 'forgehands_clone_breaker_state',
    labels: {},
    value: CLONE_BREAKER_VALUES[new CloneBreaker(jobs, () => now).snapshot().state] ?? 0,
  });
  for (const repo of [...config.allowedRepos].sort()) {
    const rate = revertRate(jobs.merges, repo, now).ratio;
    if (rate !== null)
      samples.push({ name: 'forgehands_merges_reverted_ratio', labels: { repository: repo }, value: rate });
  }
  // Bounded attempt analytics: only the configured route kind, and a quantile only where a latency sample exists.
  for (const attempt of attemptKindMetrics(jobs, now, config.allowedRepos)) {
    samples.push({ name: 'forgehands_attempt_samples', labels: { kind: attempt.kind }, value: attempt.samples });
    if (attempt.success_ratio !== null)
      samples.push({
        name: 'forgehands_attempt_success_ratio',
        labels: { kind: attempt.kind },
        value: attempt.success_ratio,
      });
    if (attempt.known_cost_ratio !== null)
      samples.push({
        name: 'forgehands_attempt_known_cost_ratio',
        labels: { kind: attempt.kind },
        value: attempt.known_cost_ratio,
      });
    if (attempt.wall_median !== null)
      samples.push({
        name: 'forgehands_attempt_wall_seconds',
        labels: { kind: attempt.kind, quantile: '0.5' },
        value: attempt.wall_median,
      });
    if (attempt.wall_p95 !== null)
      samples.push({
        name: 'forgehands_attempt_wall_seconds',
        labels: { kind: attempt.kind, quantile: '0.95' },
        value: attempt.wall_p95,
      });
  }
  for (const tier of [...new Set([...config.routes.values()].map((route) => route.tier))].sort()) {
    samples.push({
      name: 'forgehands_tier_cooldown_active',
      labels: { tier },
      value: (cooldowns.get(tier) || 0) > now ? 1 : 0,
    });
  }
  return samples;
}
