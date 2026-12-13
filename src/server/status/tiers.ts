import { INFRA_KINDS } from '../../agent/infra-failure.ts';
import { revertRate } from '../../agent/revert-rate.ts';
import type { JobStore } from '../../store/jobs.ts';
import type { DirectConfig, Job, MergeRecord } from '../../types.ts';
import { repositoryOfKey } from '../../utils/keys.ts';
import { addTokens, roundCost } from '../../utils/usage.ts';
import { FIX_ROUND_KINDS } from './jobs.ts';
import { DAY_MS } from './shared.ts';
import type { Summary, TierStats, TierTokens } from './types.ts';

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
    const repo = String(job.event?.repository?.full_name || repositoryOfKey(job.key)).toLowerCase();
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
      cost: roundCost(fresh.reduce((sum, job) => sum + (job.cost || 0), 0)),
    };
  }
  return result;
}

export const FAIL_REASONS = ['max_iterations', 'error', 'stuck', 'timeout', 'no_delivery', 'other'];

// The tier a run really ran on, from the ledger alone: the fallback route it started with, the escalation target of an escalated round, or its own route.
function tierOfJob(config: DirectConfig, job: Job): string | undefined {
  if (job.fell_back) return config.routes.get(job.fell_back)?.tier;
  const own = config.routes.get(job.label);
  return (job.escalated && own?.escalateTo ? config.routes.get(own.escalateTo) : own)?.tier;
}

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
    const repo = String(job.event?.repository?.full_name || repositoryOfKey(job.key)).toLowerCase();
    const entry = ((result[repo] ||= {})[tier] ||= emptyTokens());
    addTokens(entry, job.tokens, TIER_TOKEN_FIELDS);
  }
  return result;
}

// The tier tokens published in /status.json have three fields, not the five a ledger entry keeps.
const TIER_TOKEN_FIELDS = ['prompt', 'completion', 'cache_read'] as const;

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
    const repo = String(job.event?.repository?.full_name || repositoryOfKey(job.key)).toLowerCase();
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

// The per-repository summary of the last 7 and 30 days with the tier split and the week's token totals; a dry run starts nothing, so its
// would-be jobs are left out.
export function summarySection(config: DirectConfig, jobs: JobStore, now: number) {
  // A dry run starts nothing: its would-be jobs say nothing about merges or cost.
  const finishedJobs = jobs.list().filter((job) => job.status !== 'dry');
  const week = summarize(config, finishedJobs, jobs.merges, 7, now);
  const month = summarize(config, finishedJobs, jobs.merges, 30, now);
  const tierWeek = tierStats(config, finishedJobs, 7, now);
  const tierMonth = tierStats(config, finishedJobs, 30, now);
  const tokensWeek = tokenStats(config, finishedJobs, 7, now);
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
  return Object.fromEntries(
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
  );
}
