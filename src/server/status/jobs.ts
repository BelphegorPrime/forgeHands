import { pendingEpics } from '../../agent/epic-sweep.ts';
import { behindBlocked, blockedTickets, stalledTickets } from '../../agent/stuck.ts';
import type { WorkspaceState } from '../../agent/workspace.ts';
import type { JobLedger } from '../../store/jobs.ts';
import type { DirectConfig, EpicGapRecord, Job, TokenTotals } from '../../types.ts';
import { issueOfKey, prKey, repositoryOfKey, ticketKey } from '../../utils/keys.ts';
import { addTokens, roundCost, TOKEN_FIELDS } from '../../utils/usage.ts';
import { forgeItemUrl, issueLinksIn } from '../forge-links.ts';
import { DAY_MS } from './shared.ts';
import type {
  ExpensiveIssue,
  IssueRunUsage,
  IssueUsage,
  Run,
  RunRole,
  RunUsage,
  Status,
  UsageBreakdown,
  UsageSum,
} from './types.ts';

const emptyUsage = (): UsageSum => ({ tokens: null, cost: null, runs: 0, reported: 0 });

function addUsage(sum: UsageSum, tokens: Partial<TokenTotals> | null | undefined, cost: number | null): void {
  sum.runs += 1;
  if (tokens) {
    const total = (sum.tokens ||= { prompt: 0, completion: 0, cache_read: 0, cache_write: 0, reasoning: 0 });
    addTokens(total, tokens);
    sum.reported += 1;
  }
  if (cost !== null) sum.cost = roundCost((sum.cost ?? 0) + cost);
}

// The usage of one ticket from its runs (see IssueUsage).
export function issueUsage(
  runs: { kind: string; tokens?: Partial<TokenTotals> | null; cost: number | null }[],
): IssueUsage {
  const usage: IssueUsage = { ...emptyUsage(), by_kind: {} };
  for (const run of runs) {
    addUsage(usage, run.tokens, run.cost);
    addUsage((usage.by_kind[run.kind] ||= emptyUsage()), run.tokens, run.cost);
  }
  return usage;
}

export const spent = (tokens: Partial<TokenTotals> | null | undefined): number =>
  tokens ? (tokens.prompt || 0) + (tokens.completion || 0) + (tokens.reasoning || 0) : 0;

const emptyBreakdown = (): UsageBreakdown => ({ runs: 0, reported: 0 });

// Adds one job's raw totals to a sum. Only metrics the job actually reported count, an explicit zero included; returns whether any token field was reported.
function addRunUsage(
  sum: RunUsage,
  tokens: Partial<TokenTotals> | null | undefined,
  cost: number | undefined,
): boolean {
  let reported = false;
  if (tokens) {
    for (const field of TOKEN_FIELDS) {
      const value = tokens[field];
      if (typeof value !== 'number' || !Number.isFinite(value)) continue;
      const total = (sum.tokens ||= {});
      total[field] = (total[field] ?? 0) + value;
      reported = true;
    }
  }
  if (typeof cost === 'number' && Number.isFinite(cost)) sum.cost = (sum.cost ?? 0) + cost;
  return reported;
}

function addBreakdown(
  sum: UsageBreakdown,
  tokens: Partial<TokenTotals> | null | undefined,
  cost: number | undefined,
): void {
  sum.runs += 1;
  if (addRunUsage(sum, tokens, cost)) sum.reported += 1;
}

// The ten open tickets with the most tokens; tickets without reported tokens are left out.
export function expensiveIssues(
  issues: {
    issue: string;
    issue_url: string | null;
    title: string;
    rounds: number;
    closed?: true;
    usage?: IssueRunUsage;
  }[],
  limit = 10,
): ExpensiveIssue[] {
  return issues
    .filter((issue) => !issue.closed && spent(issue.usage?.tokens) > 0)
    .sort((a, b) => spent(b.usage?.tokens) - spent(a.usage?.tokens) || a.issue.localeCompare(b.issue))
    .slice(0, limit)
    .map((issue) => ({
      issue: issue.issue,
      issue_url: issue.issue_url,
      title: issue.title,
      rounds: issue.rounds,
      tokens: spent(issue.usage?.tokens),
      cost: issue.usage?.cost ?? null,
      runs: issue.usage?.runs ?? 0,
    }));
}

export interface CostRankingRow {
  issue: string;
  issue_url: string | null;
  title: string;
  closed?: true;
  state?: string;
  usage?: RunUsage;
  runs?: { status: string }[];
}

export interface CostRankedIssue {
  issue: string;
  issue_url: string | null;
  title: string;
  cost: number;
}

// The ten open issue tickets with the highest known cost, without reading the forge again. A standalone pull request or a main-red
// synthetic row has no issue key; a closed, deleted or unknown-cost ticket does not rank. Unrounded costs sort, ties by issue key.
export function mostExpensiveOpenIssues(rows: readonly CostRankingRow[], limit = 10): CostRankedIssue[] {
  return rows
    .filter((row) => {
      if (!row.issue.includes('#') || issueOfKey(row.issue) <= 0) return false;
      if (row.closed || row.state === 'deleted' || row.state === 'deleted in the forge') return false;
      if (row.runs && deletedTicket(row.runs)) return false;
      return typeof row.usage?.cost === 'number' && Number.isFinite(row.usage.cost);
    })
    .sort((a, b) => (b.usage?.cost as number) - (a.usage?.cost as number) || a.issue.localeCompare(b.issue))
    .slice(0, Math.max(0, limit))
    .map((row) => ({
      issue: row.issue,
      issue_url: row.issue_url,
      title: row.title,
      cost: row.usage?.cost as number,
    }));
}

export const FIX_ROUND_KINDS = new Set<string | undefined>(['pull_request', 'ci_failure']);

// The role a run plays, from the route kind its label is actually configured with: an issue route is the planner only for SPLIT_LABEL or an
// EPIC_LABEL (the same predicate as Dispatcher.isPlannerLabel), any other issue run there is a worker. Unknown and role-less routes get none.
function roleOf(config: DirectConfig, label: string): RunRole | undefined {
  const kind = config.routes.get(label)?.kind;
  if (kind === 'issue') return label === config.splitLabel || config.epicLabels.has(label) ? 'planner' : 'worker';
  if (kind === 'pull_request' || kind === 'conflict' || kind === 'ci_failure') return 'worker';
  if (kind === 'ci_success' || kind === 'epic_done') return 'reviewer';
  if (kind === 'sensitive_review') return 'security_review';
  return undefined;
}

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
const deletedTicket = (runs: { status: string }[]): boolean =>
  runs.some((run) => run.status === 'deleted') &&
  !runs.some((run) => run.status === 'waiting' || run.status === 'queued' || run.status === 'running');

// A two-key merge on hold shows as the state of its pull request (TWO_KEYS_HOLD_MINUTES, HOLD_LABEL); null when none is held.
function holdState(config: DirectConfig, jobs: JobLedger, key: string, pr: number | null): string | null {
  const hold = pr ? jobs.holds.get(prKey(repositoryOfKey(key), pr)) : undefined;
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

// The tickets the ticket watchdog put on NEEDS_HUMAN_LABEL (its record's human flag): the count of runs in a row without a delivery, and the last error
// (redacted, from the ledger). Oldest first, at most 20; a closed ticket is left out.
export function needsHumanRows(config: DirectConfig, jobs: JobLedger): Status['needs_human'] {
  const closed = jobs.closedTickets();
  return [...jobs.stalled.values()]
    .filter((record) => record.human && !closed.has(ticketKey(record.repository, record.issue)))
    .sort((a, b) => a.at - b.at)
    .slice(0, 20)
    .map((record) => ({
      repository: record.repository,
      number: record.issue,
      title: record.title ?? null,
      url: forgeItemUrl(config, record.repository, 'issue', record.issue),
      count: record.count ?? 0,
      last_error: record.error ?? null,
      since: new Date(record.at).toISOString(),
    }));
}

export function humanWaitRows(
  config: DirectConfig,
  jobs: JobLedger,
  waiting: readonly HumanWaitInput[],
): Status['waiting_for_human'] {
  const closed = jobs.closedTickets();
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
      .filter((entry) => !closed.has(ticketKey(entry.repository, entry.issue)))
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
      .filter((record) => record.human && !closed.has(ticketKey(record.repository, record.issue)))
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
      .filter((record: EpicGapRecord) => record.human && !closed.has(ticketKey(record.repository, record.issue)))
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
  jobs: JobLedger;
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
      usage: IssueRunUsage;
      roles: Partial<Record<RunRole, RunUsage>>;
    }
  >();
  for (const job of jobs.list()) {
    const base = job.key.split(':')[0];
    const route = config.routes.get(job.label);
    const role = roleOf(config, job.label);
    // The branch admission resolved and stored; a ticket job from before that field shows the repository's default branch instead.
    // A pull request run can target any base, so the default branch would be a wrong stand-in there: it shows nothing.
    const pullRequestJob = base.includes('!pr') || Boolean(job.event?.pull_request);
    const resolvedBase = job.base_branch || (pullRequestJob ? null : job.event?.repository?.default_branch) || null;
    const run: Run = {
      label: job.label,
      kind: route?.kind || 'issue',
      ...(role ? { role } : {}),
      ...(resolvedBase ? { base_branch: resolvedBase } : {}),
      status: job.status,
      result: job.result && PUBLIC_RUN_RESULTS.has(job.result) ? job.result : undefined,
      conversation: null,
      infra_wait: job.status === 'queued' && (job.infra_retry ?? 0) > 0,
      pr: job.event?.pull_request?.number || null,
      started: job.started ? new Date(job.started).toISOString() : null,
      finished: job.finished ? new Date(job.finished).toISOString() : null,
      cost: typeof job.cost === 'number' ? roundCost(job.cost) : null,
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
      ...(job.tokens ? { tokens: job.tokens } : {}),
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
      usage: { runs: 0, reported: 0, by_kind: {} },
      roles: {},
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
    // Raw job totals, once per job: no rounded display value, no status filter. Only classified runs feed a role total.
    addBreakdown(entry.usage, job.tokens, job.cost);
    addBreakdown((entry.usage.by_kind[run.kind] ||= emptyBreakdown()), job.tokens, job.cost);
    if (role) {
      const roleUsage = (entry.roles[role] ||= {});
      addRunUsage(roleUsage, job.tokens, job.cost);
      // A reported job keeps its role; one with no metric at all does not leave an empty bag behind.
      if (!roleUsage.tokens && roleUsage.cost === undefined) delete entry.roles[role];
    }
    entry.runs.push(run);
    entry.last = Math.max(entry.last, job.finished || job.started || job.created);
    byIssue.set(base, entry);
  }
  // An issue is closed when every job of it is marked (see JobStore.markClosed): a new run on a reopened issue shows it as open again.
  const closed = jobs.closedTickets();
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
      const issueNumber = issueOfKey(entry.key);
      const chain = closed.has(entry.key) ? [] : (behind.get(entry.key) ?? []);
      const gaps = closed.has(entry.key) ? [] : (behindGaps.get(entry.key) ?? []);
      const stalled = closed.has(entry.key) ? [] : (behindStalled.get(entry.key) ?? []);
      // The last merge decision of an open pull request (the merger keeps it by "repo#<pr>"; a merged one leaves it).
      const decision =
        pr && !closed.has(entry.key) ? decisions?.get(ticketKey(repositoryOfKey(entry.key), pr)) : undefined;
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
          (issueNumber ? forgeItemUrl(config, repositoryOfKey(entry.key), 'issue', issueNumber) : null),
        title: entry.title,
        pr,
        pr_url: entry.prUrl || (pr ? forgeItemUrl(config, repositoryOfKey(entry.key), 'pr', pr) : null),
        rounds,
        state,
        state_links: issueLinksIn(config, repositoryOfKey(entry.key), state),
        blocked_by_stuck: chain,
        blocked_by_epic_gaps: gaps,
        ...(decision ? { merge_decision: { reason: decision.reason, at: new Date(decision.at).toISOString() } } : {}),
        ...(closed.has(entry.key) ? { closed: true as const } : {}),
        runs: entry.runs.map(({ created: _created, infra_wait: _infraWait, ...run }) => run),
        usage: entry.usage,
        ...(Object.keys(entry.roles).length ? { usage_by_role: entry.roles } : {}),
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
