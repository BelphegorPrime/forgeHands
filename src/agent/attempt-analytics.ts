import type { JobLedger } from '../store/jobs.ts';
import type { AttemptRecord } from '../types.ts';
import { percentile } from '../utils/stats.ts';
import { type SpentTokens, spentTokens } from '../utils/usage.ts';
import { attemptOutcomes } from './attempt-outcomes.ts';
import { ROUTE_KINDS } from './run-states.ts';

// A rolling window over the retained attempts (the ledger keeps 30 days). Everything here is a read-only view of recorded facts:
// no attempt, merge or revert is inferred, and no outcome is credited to one model.
export const ATTEMPT_ANALYTICS_DAYS = 30;
export const ATTEMPT_ANALYTICS_WINDOW_MS = ATTEMPT_ANALYTICS_DAYS * 24 * 60 * 60 * 1000;
// Beyond this many distinct values a dimension is cut to the most common ones, so its size stays bounded.
export const ATTEMPT_DIMENSION_LIMIT = 20;
export const ATTEMPT_UNKNOWN = 'unknown';
export const ATTEMPT_OTHER = 'other';

export interface AttemptLatency {
  // Terminal attempts with both timestamps of the latency; missing timestamps are left out here but stay in the group's samples.
  samples: number;
  median: number | null;
  p95: number | null;
}

export interface AttemptReviews {
  // Attempts with an observed verdict (approved, changes_requested, blocked or no_verdict); the counts add up to it.
  observed: number;
  approved: number;
  changes_requested: number;
  blocked: number;
  no_verdict: number;
}

export interface AttemptGroup {
  // The published value of the dimension, or `unknown`/`other` (see ATTEMPT_DIMENSION_LIMIT).
  value: string;
  samples: number;
  wall: AttemptLatency;
  queue: AttemptLatency;
  success: { count: number; rate: number | null };
  // Attempts that are a retry or a follow-up round, and attempts with an observed review verdict.
  retries: number;
  rounds: number;
  reviews: AttemptReviews;
  tokens: { samples: number; coverage: number | null };
  // Tokens the group's attempts spent (prompt, completion, reasoning); null when none reported a counter, never 0.
  spent: SpentTokens | null;
  cost: { samples: number; coverage: number | null };
}

export interface AttemptCohort {
  merges: number;
  reverts: number;
  reopens: number;
  // One unreverted confirmed merge per issue; a revert removes the credit.
  verified_completions: number;
}

export interface AttemptCurrency {
  currency: string;
  // Spend on every in-scope terminal attempt in this currency, failed retries and reverted work included.
  spend: number;
  // Attempts with a reported amount in this currency, and their share of all in-scope terminal attempts.
  samples: number;
  coverage: number | null;
  // Spend per verified completion of the window; null when there is none, never a division by attempted runs.
  spend_per_verified_completion: number | null;
}

export interface AttemptAnalytics {
  window_days: number;
  // In-scope terminal attempts of the window (an allowed repository, a recorded finish inside the window).
  samples: number;
  dimensions: {
    route: AttemptGroup[];
    requested_model: AttemptGroup[];
    actual_model: AttemptGroup[];
    kind: AttemptGroup[];
  };
  // Issue-level delivery facts, kept apart from the per-attempt execution results.
  issue_cohort: AttemptCohort;
  currencies: AttemptCurrency[];
}

// The gauge values Prometheus may show: only the configured route kind, so no route, provider or model name becomes a label.
export interface AttemptKindMetric {
  kind: string;
  samples: number;
  success_ratio: number | null;
  known_cost_ratio: number | null;
  wall_median: number | null;
  wall_p95: number | null;
}

// Nearest rank percentile of a sorted list; null for an empty one.
// The median of a sorted list averages the two middle samples when the count is even; null for an empty one.
const median = (sorted: number[]): number | null => {
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
};

const ratio = (part: number, whole: number): number | null =>
  whole > 0 ? Math.round((part / whole) * 1e6) / 1e6 : null;
const money = (value: number): number => Math.round(value * 1e6) / 1e6;

const latency = (values: number[]): AttemptLatency => {
  const sorted = [...values].sort((a, b) => a - b);
  return { samples: sorted.length, median: median(sorted), p95: percentile(sorted, 0.95) };
};

const lexical = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

type PublicAttemptLabels = {
  routes?: ReadonlySet<string>;
  models?: ReadonlySet<string>;
};

// Shape is only an additional guard. A value is public only if it matches trusted configuration.
const SAFE_ROUTE = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,127}$/;
const SAFE_MODEL = /^(?=.{1,128}$)[A-Za-z0-9][A-Za-z0-9._+:-]*(?:\/[A-Za-z0-9][A-Za-z0-9._+:-]*)*$/;
const publicIdentifier = (value: string | null, allowed: ReadonlySet<string> | undefined, shape: RegExp): string =>
  value !== null && allowed?.has(value) && shape.test(value) ? value : ATTEMPT_UNKNOWN;

// Only ISO 4217 codes are currencies; a free-form ledger string is not published as one.
const CURRENCY_CODES = new Set(Intl.supportedValuesOf('currency'));
const canonicalCurrency = (value: string): string | null => {
  const upper = value.toUpperCase();
  return CURRENCY_CODES.has(upper) ? upper : null;
};

function terminalAttempts(
  jobs: JobLedger,
  now: number,
  allowedRepositories: Iterable<string> | undefined,
): AttemptRecord[] {
  const allowed =
    allowedRepositories === undefined ? null : new Set([...allowedRepositories].map((repo) => repo.toLowerCase()));
  const since = now - ATTEMPT_ANALYTICS_WINDOW_MS;
  return jobs
    .listAttempts(now)
    .filter(
      (attempt) =>
        attempt.finishedAt !== null &&
        attempt.finishedAt >= since &&
        attempt.finishedAt <= now &&
        (allowed === null || allowed.has(attempt.repository.toLowerCase())),
    );
}

// The raw dimension value: missing becomes `unknown`, and a task kind outside the fixed route kinds becomes `other`.
function dimensionValue(
  attempt: AttemptRecord,
  dimension: keyof AttemptAnalytics['dimensions'],
  labels: PublicAttemptLabels,
): string {
  if (dimension === 'kind') {
    if (!attempt.workflowKind) return ATTEMPT_UNKNOWN;
    return (ROUTE_KINDS as readonly string[]).includes(attempt.workflowKind) ? attempt.workflowKind : ATTEMPT_OTHER;
  }
  const value =
    dimension === 'route'
      ? attempt.route
      : dimension === 'requested_model'
        ? attempt.requestedModel
        : attempt.actualModel;
  return dimension === 'route'
    ? publicIdentifier(value, labels.routes, SAFE_ROUTE)
    : publicIdentifier(value, labels.models, SAFE_MODEL);
}

function summarizeGroup(value: string, attempts: AttemptRecord[]): AttemptGroup {
  const walls: number[] = [];
  const queues: number[] = [];
  const reviews: AttemptReviews = {
    observed: 0,
    approved: 0,
    changes_requested: 0,
    blocked: 0,
    no_verdict: 0,
  };
  let finished = 0;
  let retries = 0;
  let rounds = 0;
  let knownTokens = 0;
  let knownCost = 0;
  for (const attempt of attempts) {
    if (attempt.finishedAt !== null) walls.push(Math.max(0, attempt.finishedAt - attempt.startedAt) / 1000);
    if (attempt.queuedAt !== null) queues.push(Math.max(0, attempt.startedAt - attempt.queuedAt) / 1000);
    if (attempt.terminalReason === 'finished') finished += 1;
    if (attempt.retry > 0) retries += 1;
    if (attempt.round > 0) rounds += 1;
    if (attempt.reviewVerdict !== null) {
      reviews.observed += 1;
      reviews[attempt.reviewVerdict] += 1;
    }
    if (attempt.tokens !== null) knownTokens += 1;
    if (attempt.costAmount !== null) knownCost += 1;
  }
  return {
    value,
    samples: attempts.length,
    wall: latency(walls),
    queue: latency(queues),
    success: { count: finished, rate: ratio(finished, attempts.length) },
    retries,
    rounds,
    reviews,
    tokens: { samples: knownTokens, coverage: ratio(knownTokens, attempts.length) },
    spent: spentTokens(attempts.map((attempt) => attempt.tokens)),
    cost: { samples: knownCost, coverage: ratio(knownCost, attempts.length) },
  };
}

// Keep the most common values (ties broken lexically) and fold the rest into `other`; `unknown` is always its own group.
function dimensionGroups(
  attempts: AttemptRecord[],
  dimension: keyof AttemptAnalytics['dimensions'],
  labels: PublicAttemptLabels,
): AttemptGroup[] {
  const raw = new Map<string, AttemptRecord[]>();
  for (const attempt of attempts) {
    const value = dimensionValue(attempt, dimension, labels);
    const list = raw.get(value);
    if (list) list.push(attempt);
    else raw.set(value, [attempt]);
  }
  const ranked = [...raw.entries()]
    .filter(([value]) => value !== ATTEMPT_UNKNOWN && value !== ATTEMPT_OTHER)
    .sort((a, b) => b[1].length - a[1].length || lexical(a[0], b[0]))
    .slice(0, ATTEMPT_DIMENSION_LIMIT)
    .map(([value]) => value);
  const kept = new Set([...ranked, ATTEMPT_UNKNOWN, ATTEMPT_OTHER]);
  const published = new Map<string, AttemptRecord[]>();
  for (const [value, list] of raw) {
    const target = value === ATTEMPT_UNKNOWN || kept.has(value) ? value : ATTEMPT_OTHER;
    published.set(target, [...(published.get(target) ?? []), ...list]);
  }
  const groups = [...published.entries()].map(([value, list]) => summarizeGroup(value, list));
  return groups.sort((a, b) => {
    if (a.value === ATTEMPT_OTHER) return 1;
    if (b.value === ATTEMPT_OTHER) return -1;
    if (a.value === ATTEMPT_UNKNOWN) return 1;
    if (b.value === ATTEMPT_UNKNOWN) return -1;
    return lexical(a.value, b.value);
  });
}

// The issue-level cohort, from the recorded merge, revert and reopen facts; kept out of the per-attempt groups so no model owns it.
function cohort(jobs: JobLedger, now: number, allowedRepositories: Iterable<string> | undefined): AttemptCohort {
  const allowed =
    allowedRepositories === undefined ? null : new Set([...allowedRepositories].map((repo) => repo.toLowerCase()));
  const outcomes = attemptOutcomes(jobs, now).filter(
    (outcome) => allowed === null || allowed.has(outcome.repository.toLowerCase()),
  );
  return {
    merges: outcomes.filter((outcome) => outcome.merged === true).length,
    reverts: outcomes.filter((outcome) => outcome.reverted === true).length,
    reopens: outcomes.filter((outcome) => outcome.reopened === true).length,
    verified_completions: outcomes.reduce((sum, outcome) => sum + outcome.verifiedCompletions, 0),
  };
}

// Spend per currency over the same terminal attempts. Currencies are never summed, and a currency is never divided by attempts.
function currencies(attempts: AttemptRecord[], verifiedCompletions: number): AttemptCurrency[] {
  const totals = new Map<string, { spend: number; samples: number }>();
  for (const attempt of attempts) {
    if (attempt.costAmount === null || attempt.costCurrency === null) continue;
    const currency = canonicalCurrency(attempt.costCurrency);
    if (currency === null) continue;
    const entry = totals.get(currency) ?? { spend: 0, samples: 0 };
    entry.spend += attempt.costAmount;
    entry.samples += 1;
    totals.set(currency, entry);
  }
  return [...totals.entries()]
    .sort((a, b) => b[1].samples - a[1].samples || lexical(a[0], b[0]))
    .slice(0, ATTEMPT_DIMENSION_LIMIT)
    .map(([currency, entry]) => ({
      currency,
      spend: money(entry.spend),
      samples: entry.samples,
      coverage: ratio(entry.samples, attempts.length),
      spend_per_verified_completion:
        verifiedCompletions > 0 && entry.samples > 0 ? money(entry.spend / verifiedCompletions) : null,
    }));
}

// Bounded, read-only analytics of the retained attempts: separate groups per dimension (never a Cartesian product), the issue-level
// delivery cohort apart from execution success, and spend per reported currency. `allowedRepositories` filters at publication.
export function attemptAnalytics(
  jobs: JobLedger,
  now: number,
  allowedRepositories?: Iterable<string>,
  labels: PublicAttemptLabels = {},
): AttemptAnalytics {
  const attempts = terminalAttempts(jobs, now, allowedRepositories);
  const issueCohort = cohort(jobs, now, allowedRepositories);
  return {
    window_days: ATTEMPT_ANALYTICS_DAYS,
    samples: attempts.length,
    dimensions: {
      route: dimensionGroups(attempts, 'route', labels),
      requested_model: dimensionGroups(attempts, 'requested_model', labels),
      actual_model: dimensionGroups(attempts, 'actual_model', labels),
      kind: dimensionGroups(attempts, 'kind', labels),
    },
    issue_cohort: issueCohort,
    currencies: currencies(attempts, issueCohort.verified_completions),
  };
}

// The Prometheus view: terminal attempts by configured route kind only, with the ratios and quantiles that are known.
export function attemptKindMetrics(
  jobs: JobLedger,
  now: number,
  allowedRepositories?: Iterable<string>,
): AttemptKindMetric[] {
  const buckets = new Map<string, AttemptRecord[]>();
  for (const attempt of terminalAttempts(jobs, now, allowedRepositories)) {
    const kind =
      attempt.workflowKind && (ROUTE_KINDS as readonly string[]).includes(attempt.workflowKind)
        ? attempt.workflowKind
        : ATTEMPT_OTHER;
    const list = buckets.get(kind);
    if (list) list.push(attempt);
    else buckets.set(kind, [attempt]);
  }
  return [...buckets.entries()]
    .sort((a, b) => lexical(a[0], b[0]))
    .map(([kind, attempts]) => {
      const group = summarizeGroup(kind, attempts);
      return {
        kind,
        samples: group.samples,
        success_ratio: group.success.rate,
        known_cost_ratio: group.cost.coverage,
        wall_median: group.wall.samples > 0 ? group.wall.median : null,
        wall_p95: group.wall.samples > 0 ? group.wall.p95 : null,
      };
    });
}
