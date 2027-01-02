// The states of a run and the limits the dispatcher and its collaborators share, with the helpers that read a conversation's usage.
import type { IdleCounts, Job, Json, TokenTotals } from '../types.ts';
import { type Decoder, decodeIssue } from '../utils/decoder.ts';
import { TOKEN_FIELDS } from '../utils/usage.ts';

// `paused` counts: the run stopped (an OpenHands restart, or POST /pause). It is an interruption, so it is resumed (see resume), not a verdict on the ticket.
export const TERMINAL = new Set(['finished', 'error', 'stuck', 'deleted', 'paused', 'max_iterations']);
export const RETRY_BASE_MS = 60000;
export const MAX_ATTEMPTS = 3;
// Routes that count as a follow-up round of an issue (a review run does not).
export const ROUND_KINDS = new Set<string | undefined>(['pull_request', 'ci_failure', 'conflict']);
export const ERROR_RETRY_DELAY_MS = 60000;
// Errors of a gateway that has no model left to ask: treated like a quota that is used up.
export const UNAVAILABLE_CODES = new Set(['LLMServiceUnavailableError', 'BadGatewayError', 'LLMTimeoutError']);
// The last this many started runs decide what a repository has had so far (see pickNext).
export const RECENT_STARTS = 50;
// WAIT_FOR_SAME_FILES looks at no more open pull requests than this per check.
export const FILE_PULLS_LOOKED_AT = 20;
export const ACTIVE_STATUSES = new Set(['waiting', 'queued', 'running']);
// Stage A (RESUME_ATTEMPTS): the states a run is continued in, on its own conversation. A run that reached its iteration limit is not among
// them: nothing in the API raises that limit of a conversation, so the same run would end the same way (see resume).
export const RESUMABLE = new Set(['stuck', 'timeout']);
// A paused run (PAUSE_RESUMES) is continued with its own message: nothing went wrong with the ticket, the agent was interrupted.
export const PAUSE_MESSAGE =
  'The run was interrupted (the agent server was restarted or the conversation was paused). Continue from where you stopped: check the state of the branch and of your last step, then finish the task and end with the finish tool.';
// A continued run is given this long before its state counts again: the state it stopped in may still be reported for a moment.
export const RESUME_SETTLE_MS = 60000;
// Stage B (FAILURE_ESCALATE): the states after which a round starts once more on the profile of its escalate_to route (see escalateFailure).
// For issue runs, checkDelivery handles no_delivery separately.
export const ESCALATABLE = new Set(['stuck', 'timeout', 'max_iterations', 'no_delivery']);
// The idle line is logged again after this long when nothing about the waiting work has changed (see reportIdle).
export const IDLE_LOG_EVERY_MS = 15 * 60000;
// After a stall alert no other one for this long, unless nothing waits any more (see checkStall).
export const STALL_REPEAT_MS = 6 * 3600000;
// The open dependencies of a ticket that has no waiting job in the ledger are read from the forge, at most once per ticket per this long (cached).
export const DEP_CACHE_MS = 10 * 60000;
// And at most this many such reads per pass: beyond that a ticket's edges are unknown for now (no edges, nothing is broken).
export const DEP_READS_PER_PASS = 40;

// The route kinds, as the token counter labels them (a known set, see metrics.known).
export const ROUTE_KINDS = [
  'issue',
  'pull_request',
  'ci_failure',
  'ci_success',
  'epic_done',
  'conflict',
  'sensitive_review',
  'main_red',
];
export const TOKEN_TYPES = ['prompt', 'completion', 'cache_read', 'reasoning'] as const;

// The transport can omit counters. Never coerce malformed or missing counters to zero.
const decodeUsageNumber: Decoder<number> = (value) => {
  if (typeof value !== 'number') return decodeIssue('invalid_type');
  if (!Number.isFinite(value) || value < 0) return decodeIssue('invalid_format');
  return { ok: true, value };
};

// The token records of one usage entry: OpenHands (agent-canvas) keeps the running totals per LLM in accumulated_token_usage and may leave
// the per-call list empty; the per-call list is summed only when no totals are there (older versions).
function entryTokenRecords(entry: Json): Json[] {
  const accumulated = entry?.accumulated_token_usage;
  if (accumulated && typeof accumulated === 'object') return [accumulated];
  return Array.isArray(entry?.token_usages) ? (entry.token_usages as Json[]) : [];
}

function hasValidTokenCounter(call: Json): boolean {
  return TOKEN_FIELDS.some((field) => decodeUsageNumber(call?.[field + '_tokens']).ok);
}

// Tokens of a conversation (stats.usage_to_metrics: one entry per usage id, each with its LLM calls in token_usages), summed per observed key:
// only finite nonnegative numbers count, and a field nobody reported stays absent. Null when no field was observed at all.
export function tokenUsage(data: Json): TokenTotals | null {
  const usage = data?.stats?.usage_to_metrics ?? data?.metrics?.usage_to_metrics;
  if (!usage || typeof usage !== 'object') return null;
  const totals: TokenTotals = {};
  const add = (call: Json): void => {
    for (const field of TOKEN_FIELDS) {
      const counter = decodeUsageNumber(call?.[field + '_tokens']);
      if (counter.ok) totals[field] = (totals[field] ?? 0) + counter.value;
    }
  };
  for (const entry of Object.values(usage) as Json[]) for (const call of entryTokenRecords(entry)) add(call);
  // Nothing observed is unknown, not zero.
  return Object.keys(totals).length ? totals : null;
}
// Accumulated LLM cost (USD) of a conversation: only a cost whose own stats entry carries valid tokens counts, and only when exactly one
// entry qualifies, because the ledger keeps one scalar and no amount stands for a read with several. Never summed, rounded or given a currency.
export function conversationCost(data: Json): number | null {
  const usage = data?.stats?.usage_to_metrics;
  if (!usage || typeof usage !== 'object') return null;
  let cost: number | null = null;
  for (const entry of Object.values(usage) as Json[]) {
    const observed = decodeUsageNumber(entry?.accumulated_cost);
    if (!observed.ok || !entryTokenRecords(entry).some(hasValidTokenCounter)) continue;
    if (cost !== null) return null;
    cost = observed.value;
  }
  return cost;
}

// The idle line: how many waiting jobs wait for what (see Dispatcher.reportIdle). `could_start` is only named when it is not 0.
export function idleLine(reasons: IdleCounts, tiers: string[]): string {
  const total = Object.values(reasons).reduce((sum, count) => sum + count, 0);
  return (
    'idle: ' +
    total +
    ' waiting: ' +
    reasons.dependencies +
    ' on dependencies, ' +
    reasons.files +
    ' on files of older tickets, ' +
    reasons.quota +
    ' held (quota ' +
    (tiers.join('/') || 'none') +
    '), ' +
    reasons.disk +
    ' held (low disk), ' +
    reasons.hourly +
    ' over the hourly limit, ' +
    reasons.concurrency +
    ' over a concurrency limit' +
    (reasons.clone_breaker ? ', ' + reasons.clone_breaker + ' held (clone breaker)' : '') +
    (reasons.control ? ', ' + reasons.control + ' held (control)' : '') +
    (reasons.profile ? ', ' + reasons.profile + ' on a tier their factory profile does not allow' : '') +
    (reasons.could_start ? ', ' + reasons.could_start + ' could start but did not' : '') +
    (reasons.cycle ? ', ' + reasons.cycle + ' in a dependency cycle' : '') +
    (reasons.stuck ? ', ' + reasons.stuck + ' behind a blocked pull request' : '')
  );
}

// The note a revert's comment carries when the failed run could not turn green on a rerun (RERUN_TIMEOUT_MINUTES).
export const RERUN_NOTE: Record<'red' | 'timeout' | 'unavailable', string> = {
  red: 'A rerun of the failed run did not turn it green.',
  timeout: 'A rerun of the failed run did not finish within RERUN_TIMEOUT_MINUTES.',
  unavailable: 'No rerun of the failed run could be started.',
};
// Action run states that are not finished yet: a rerun is waited for while its run is in one of them.
export const RUN_UNFINISHED = new Set(['running', 'waiting', 'queued', 'pending', 'blocked']);

// The verdict of preExistingFailure (REVERT_ON_RED): regression, a check that was green before the merge and is red after it; pre_existing, a red
// check that was not green before it; unknown, the commit before the merge could not be read; recovered, the commit is green on the second read.
export type PreExisting = {
  verdict: 'regression' | 'pre_existing' | 'unknown' | 'recovered';
  parent?: string;
  checks: string[];
};

// A job that never started because it waits on open issue dependencies (not a file-only wait): it does not keep a CI outcome back, since its
// dependency may close only after the pull request is reviewed (#499).
export function isUnstartedDependencyWait(job: Job): boolean {
  return job.status === 'waiting' && Boolean(job.waiting_for?.length) && !job.started;
}
