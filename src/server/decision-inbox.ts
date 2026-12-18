// The decision inbox as read by status: one projection of a typed decision for /api/decisions, /status.json and the dashboard. Reads only;
// nothing here changes a decision (resolution is in src/agent/decision-workflow.ts). The projection never carries the resolution reason, the
// actor, the audit nonce or any credential, and forge text is not in it: the evidence is references only.

import type { DecisionRecord, DecisionStatus } from '../types/decision.ts';
import type { DirectConfig } from '../types.ts';
import { forgeItemUrl } from './forge-links.ts';

export const DECISION_DEFAULT_LIMIT = 25;
export const DECISION_MAX_LIMIT = 100;
const DECISION_MAX_PAGE = 10_000;
const VIEWS = ['pending', 'history'] as const;
const KINDS = ['retry_handback'] as const;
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
  recommendation: string;
  risk: string;
  provenance: string;
  evidence: { type: string; id: string; sha?: string }[];
  createdAt: string;
  expiresAt: string;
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
function newestFirst(a: DecisionRecord, b: DecisionRecord): number {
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

// One page of the inbox for a query, newest first. `total` is the count of the whole filtered view, not of the page.
export function decisionPage(
  config: DirectConfig,
  records: DecisionRecord[],
  query: DecisionQuery,
  now: number,
): DecisionPage {
  const matching = records
    .filter((record) => {
      const status = effectiveStatus(record, now);
      if (query.view === 'pending' ? !isPendingView(status) : isPendingView(status)) return false;
      if (query.repository !== undefined && record.repository !== query.repository) return false;
      if (query.kind !== undefined && record.kind !== query.kind) return false;
      return true;
    })
    .sort(newestFirst);
  const start = (query.page - 1) * query.limit;
  return {
    items: matching.slice(start, start + query.limit).map((record) => projectDecision(config, record, now)),
    page: query.page,
    limit: query.limit,
    total: matching.length,
  };
}

// The status snapshot: the feature flag, the pending count and age, and the first bounded page of pending decisions. Off, it is empty.
export function decisionInboxSnapshot(
  config: DirectConfig,
  records: DecisionRecord[],
  now: number,
  limit = DECISION_DEFAULT_LIMIT,
): DecisionInboxSnapshot {
  if (!config.decisionInbox) return { enabled: false, pending_count: 0, oldest_pending_age_seconds: 0, items: [] };
  const pending = records.filter((record) => isPendingView(effectiveStatus(record, now)));
  const oldest = pending.reduce((min, record) => Math.min(min, Date.parse(record.createdAt)), Number.POSITIVE_INFINITY);
  const page = decisionPage(config, records, { view: 'pending', page: 1, limit }, now);
  return {
    enabled: true,
    pending_count: pending.length,
    oldest_pending_age_seconds: pending.length ? Math.max(0, Math.floor((now - oldest) / 1000)) : 0,
    items: page.items,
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
