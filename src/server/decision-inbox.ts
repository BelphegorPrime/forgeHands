// The decision inbox as read by status: one projection of a typed decision for /api/decisions, /status.json and the dashboard. Reads only;
// nothing here changes a decision (resolution is in src/agent/decision-workflow.ts). The projection never carries the resolution reason, the
// actor, the audit nonce or any credential, and forge text is not in it: the evidence is references only.

import type { JobLedger } from '../store/jobs.ts';
import type { DecisionRecord, DecisionStatus } from '../types/decision.ts';
import type { DirectConfig, StalledRecord, StuckRecord } from '../types.ts';
import { ticketKey } from '../utils/keys.ts';
import { forgeItemUrl } from './forge-links.ts';

export const DECISION_DEFAULT_LIMIT = 25;
export const DECISION_MAX_LIMIT = 100;
const DECISION_MAX_PAGE = 10_000;
const VIEWS = ['pending', 'history'] as const;
// The read-only rows of human blockers (see humanBlockerItems) carry these kinds; no typed decision has one.
const BLOCKER_KINDS = ['legacy_handback', 'native_gate'] as const;
const KINDS = ['retry_handback', ...BLOCKER_KINDS] as const;
const QUERY_KEYS = ['view', 'repository', 'kind', 'page', 'limit'] as const;
const REPOSITORY = /^[^/\s]+\/[^/\s]+$/;

export interface DecisionItem {
  id: string;
  version: number;
  repository: string;
  issue: number;
  pr: number | null;
  issue_url: string | null;
  pr_url: string | null;
  kind: string;
  status: DecisionStatus;
  reason: string;
  scope: string;
  options: { id: string; label: string; consequence: string }[];
  /** Null for a blocker row, which has no options to recommend. */
  recommendation: string | null;
  /** Null for a blocker row: nothing is weighed there. */
  risk: string | null;
  provenance: string;
  evidence: { type: string; id: string; sha?: string }[];
  createdAt: string;
  /** Null for a blocker row: it has no window, it waits until the human takes the label off or the ticket closes. */
  expiresAt: string | null;
  /** Durable: the decision was marked stale by the workflow. An unverified head is not "fresh"; status reads never ask the forge. */
  stale: boolean;
  /** Eligibility of the workflow, not a viewer's permission: an open, unexpired decision that the operator can still answer. */
  resolvable: boolean;
}

export interface DecisionQuery {
  view: (typeof VIEWS)[number];
  repository?: string;
  kind?: (typeof KINDS)[number];
  page: number;
  limit: number;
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

// The effective status of a record at a time: an unanswered pending or deferred decision at its window's end reads as expired (no option is applied).
export function effectiveStatus(record: DecisionRecord, now: number): DecisionStatus {
  if ((record.status === 'pending' || record.status === 'deferred') && Date.parse(record.expiresAt) <= now)
    return 'expired';
  return record.status;
}

// Pending means still open for an answer: a pending or deferred decision. History is everything that was answered or ended.
export function isPendingView(status: DecisionStatus): boolean {
  return status === 'pending' || status === 'deferred';
}

export function projectDecision(config: DirectConfig, record: DecisionRecord, now: number): DecisionItem {
  const status = effectiveStatus(record, now);
  const issueUrl = forgeItemUrl(config, record.repository, 'issue', record.issue);
  const prUrl = record.pull ? forgeItemUrl(config, record.repository, 'pr', record.pull) : null;
  return {
    id: record.id,
    version: record.version,
    repository: record.repository,
    issue: record.issue,
    pr: record.pull ?? null,
    issue_url: issueUrl,
    pr_url: prUrl,
    kind: record.kind,
    status,
    reason: record.reason,
    scope: record.scope,
    options: record.options.map(({ id, label, consequence }) => ({ id, label, consequence })),
    recommendation: record.recommended,
    risk: record.risk,
    provenance: record.provenance,
    evidence: record.evidence.map(({ type, id, sha }) => (sha === undefined ? { type, id } : { type, id, sha })),
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    stale: status === 'stale',
    resolvable: isPendingView(status) && status === record.status,
  };
}

// Newest first, the ID as the tie-break, so that a page boundary is stable.
function newestFirst(a: { createdAt: string; id: string }, b: { createdAt: string; id: string }): number {
  return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
}

export type DecisionQueryResult = { ok: true; query: DecisionQuery } | { ok: false; error: string };

// Only the closed keys and the closed values are read; each one at most once. Anything else is a 400 that names no value of the request.
export function parseDecisionQuery(search: string): DecisionQueryResult {
  const params = new URLSearchParams(search);
  for (const key of new Set(params.keys())) {
    if (!(QUERY_KEYS as readonly string[]).includes(key) || params.getAll(key).length !== 1)
      return { ok: false, error: 'invalid_query' };
  }
  const view = params.get('view') ?? 'pending';
  if (!(VIEWS as readonly string[]).includes(view)) return { ok: false, error: 'invalid_view' };
  const repository = params.get('repository') ?? undefined;
  if (repository !== undefined && !REPOSITORY.test(repository)) return { ok: false, error: 'invalid_repository' };
  const kind = params.get('kind') ?? undefined;
  if (kind !== undefined && !(KINDS as readonly string[]).includes(kind)) return { ok: false, error: 'invalid_kind' };
  const page = integerOf(params.get('page'), 1, DECISION_MAX_PAGE);
  if (page === null) return { ok: false, error: 'invalid_page' };
  const limit = integerOf(params.get('limit'), DECISION_DEFAULT_LIMIT, DECISION_MAX_LIMIT);
  if (limit === null) return { ok: false, error: 'invalid_limit' };
  return {
    ok: true,
    query: {
      view: view as DecisionQuery['view'],
      ...(repository !== undefined && { repository }),
      ...(kind !== undefined && { kind: kind as DecisionQuery['kind'] }),
      page,
      limit,
    },
  };
}

// A whole number from 1 to max; the default when absent. Anything else (a sign, a fraction, a space) is null.
function integerOf(raw: string | null, fallback: number, max: number): number | null {
  if (raw === null) return fallback;
  if (!/^[1-9][0-9]{0,8}$/.test(raw)) return null;
  const value = Number(raw);
  return value <= max ? value : null;
}

// One page of the inbox for a query, newest first. Typed decisions and blocker rows form one list, so a page and the total cover both.
// `total` is the count of the whole filtered view, not of the page. Blocker rows are only ever pending.
export function decisionPage(
  config: DirectConfig,
  records: DecisionRecord[],
  query: DecisionQuery,
  now: number,
  blockers: readonly DecisionItem[] = [],
): DecisionPage {
  const typed = records
    .filter((record) => {
      const status = effectiveStatus(record, now);
      if (query.view === 'pending' ? !isPendingView(status) : isPendingView(status)) return false;
      if (query.repository !== undefined && record.repository !== query.repository) return false;
      if (query.kind !== undefined && record.kind !== query.kind) return false;
      return true;
    })
    .map((record) => projectDecision(config, record, now));
  const rows = query.view === 'pending' ? blockers.filter((item) => matchesBlockerFilters(item, query)) : [];
  const matching = [...typed, ...rows].sort(newestFirst);
  const start = (query.page - 1) * query.limit;
  return {
    items: matching.slice(start, start + query.limit),
    page: query.page,
    limit: query.limit,
    total: matching.length,
  };
}

function matchesBlockerFilters(item: DecisionItem, query: DecisionQuery): boolean {
  if (query.repository !== undefined && item.repository !== query.repository) return false;
  if (query.kind !== undefined && item.kind !== query.kind) return false;
  return true;
}

// The status snapshot: the feature flag, the pending count and age, and the first bounded page of pending items. Off, it is empty.
// `blockers` (see humanBlockerItems) count as pending items; the gauges count typed decisions only, so they pass none.
export function decisionInboxSnapshot(
  config: DirectConfig,
  records: DecisionRecord[],
  now: number,
  limit = DECISION_DEFAULT_LIMIT,
  blockers: readonly DecisionItem[] = [],
): DecisionInboxSnapshot {
  if (!config.decisionInbox) return { enabled: false, pending_count: 0, oldest_pending_age_seconds: 0, items: [] };
  const pending = records.filter((record) => isPendingView(effectiveStatus(record, now)));
  const pendingCount = pending.length + blockers.length;
  const oldest = [...pending.map((record) => record.createdAt), ...blockers.map((item) => item.createdAt)].reduce(
    (min, at) => Math.min(min, Date.parse(at)),
    Number.POSITIVE_INFINITY,
  );
  const page = decisionPage(config, records, { view: 'pending', page: 1, limit }, now, blockers);
  return {
    enabled: true,
    pending_count: pendingCount,
    oldest_pending_age_seconds: pendingCount ? Math.max(0, Math.floor((now - oldest) / 1000)) : 0,
    items: page.items,
  };
}

// The human blockers the ledger already tracks, as read-only rows: a legacy hand-back (the ticket watchdog called a human for a stalled ticket)
// and a native gate (a pull request the watchdog found blocked on its review or merge). Neither has an end state in the ledger, so no history row
// is made, and neither has an option, so the write path never sees their IDs. A stalled ticket that a pending typed decision already covers is
// left out, so one hand-back is one row.
export function humanBlockerItems(
  config: DirectConfig,
  jobs: Pick<JobLedger, 'stalled' | 'stuck' | 'closedTickets'>,
  records: DecisionRecord[],
  now: number,
): DecisionItem[] {
  if (!config.decisionInbox) return [];
  const closed = jobs.closedTickets();
  const covered = new Set(
    records
      .filter((record) => isPendingView(effectiveStatus(record, now)))
      .map((record) => ticketKey(record.repository, record.issue)),
  );
  const items: DecisionItem[] = [];
  for (const record of jobs.stalled.values()) {
    if (!record.human) continue;
    const key = ticketKey(record.repository, record.issue);
    if (closed.has(key) || covered.has(key)) continue;
    items.push(legacyHandbackRow(config, record));
  }
  for (const record of jobs.stuck.values()) {
    // A revert pull request without a ticket is left out, as the status page leaves it out.
    if (!record.blocked || record.issue <= 0 || closed.has(ticketKey(record.repository, record.issue))) continue;
    items.push(nativeGateRow(config, record));
  }
  return items.sort(newestFirst);
}

function legacyHandbackRow(config: DirectConfig, record: StalledRecord): DecisionItem {
  return blockerRow(config, {
    kind: 'legacy_handback',
    id: `blocker:legacy_handback:${ticketKey(record.repository, record.issue)}`,
    repository: record.repository,
    issue: record.issue,
    pr: null,
    reason: 'stalled_ticket',
    evidence: [],
    at: record.at,
  });
}

function nativeGateRow(config: DirectConfig, record: StuckRecord): DecisionItem {
  return blockerRow(config, {
    kind: 'native_gate',
    id: `blocker:native_gate:${record.repository.toLowerCase()}#pr${record.number}`,
    repository: record.repository,
    issue: record.issue,
    pr: record.number,
    reason: record.why,
    evidence: [{ type: 'pull_request', id: String(record.number), sha: record.sha }],
    at: record.blocked_at ?? record.eligible_at,
  });
}

function blockerRow(
  config: DirectConfig,
  row: {
    kind: (typeof BLOCKER_KINDS)[number];
    id: string;
    repository: string;
    issue: number;
    pr: number | null;
    reason: string;
    evidence: { type: string; id: string; sha?: string }[];
    at: number;
  },
): DecisionItem {
  return {
    id: row.id,
    version: 0,
    repository: row.repository,
    issue: row.issue,
    pr: row.pr,
    issue_url: forgeItemUrl(config, row.repository, 'issue', row.issue),
    pr_url: row.pr === null ? null : forgeItemUrl(config, row.repository, 'pr', row.pr),
    kind: row.kind,
    status: 'pending',
    reason: row.reason,
    scope: `issue:${row.repository}#${row.issue}`,
    options: [],
    recommendation: null,
    risk: null,
    provenance: 'ledger',
    evidence: row.evidence,
    createdAt: new Date(row.at).toISOString(),
    expiresAt: null,
    stale: false,
    resolvable: false,
  };
}

// The gauges: the pending count and the age of the oldest pending decision, zero while the feature is off or nothing is pending.
export function decisionGauges(
  config: DirectConfig,
  records: DecisionRecord[],
  now: number,
): { pending: number; oldestAgeSeconds: number } {
  const snapshot = decisionInboxSnapshot(config, records, now, 0);
  return { pending: snapshot.pending_count, oldestAgeSeconds: snapshot.oldest_pending_age_seconds };
}
