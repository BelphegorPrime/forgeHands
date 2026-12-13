import { pendingEpics } from '../../agent/epic-sweep.ts';
import { holdKey } from '../../agent/merge.ts';
import { behindBlocked, blockedTickets, stalledTickets } from '../../agent/stuck.ts';
import type { WorkspaceState } from '../../agent/workspace.ts';
import type { JobStore } from '../../store/jobs.ts';
import type { DirectConfig, EpicGapRecord, Job, TokenTotals } from '../../types.ts';
import { forgeItemUrl, issueLinksIn } from '../forge-links.ts';
import { DAY_MS, finiteOrZero } from './shared.ts';
import type { ExpensiveIssue, IssueUsage, Run, Status, UsageSum } from './types.ts';

export const TOKEN_FIELDS = ['prompt', 'completion', 'cache_read', 'cache_write', 'reasoning'] as const;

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

export const spent = (tokens: Partial<TokenTotals> | null): number =>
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

export const FIX_ROUND_KINDS = new Set<string | undefined>(['pull_request', 'ci_failure']);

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
export function stateOf(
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

function closedTickets(jobs: JobStore): Set<string> {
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

// The per-issue rows of the status page: runs grouped by ticket, the state each ticket is in and the waits behind blocked tickets. `all`
// keeps closed tickets older than STATUS_HIDE_DAYS in the list; `decisions` are the merger's last decisions by "repo#<pr>".
interface IssueRowsInput {
  config: DirectConfig;
  jobs: JobStore;
  now: number;
  all?: boolean;
  workspace?: WorkspaceState | null;
  decisions?: Map<string, { reason: string; at: number }>;
}

export function issueRows({ config, jobs, now, all, workspace = null, decisions }: IssueRowsInput) {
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
  for (const job of jobs.list()) {
    const base = job.key.split(':')[0];
    const route = config.routes.get(job.label);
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
  const hideBefore = config.statusHideDays > 0 && !all ? now - config.statusHideDays * DAY_MS : null;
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
        pr && !closed.has(entry.key) ? decisions?.get(entry.key.split(/[#!]/)[0].toLowerCase() + '#' + pr) : undefined;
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
  return { issues, hidden, closed };
}
