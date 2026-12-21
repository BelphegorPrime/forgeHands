// The private audit timeline over HTTP: /api/audit (a page of events), /api/audit/export (the same pages as NDJSON) and /api/audit/replay
// (one ticket projected as of an event or a UTC time). Reads come only from the status token or a signed status session. Without a token
// the timeline is closed even when STATUS_PUBLIC is set, so public status never carries audit records.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { AuditEvent, AuditGap, AuditSnapshot } from '../store/audit.ts';
import { projectAudit } from '../store/audit-replay.ts';
import type { StatusSessions } from './auth.ts';
import { decideStatusAccess, type StatusAuthConfig, type StatusAuthInput } from './status-auth.ts';

export const AUDIT_DEFAULT_PAGE = 50;
export const AUDIT_MAX_PAGE = 100;

const REPOSITORY = /^[a-z0-9._-]{1,100}\/[a-z0-9._-]{1,100}$/;
const CORRELATION =
  /^[a-z0-9._-]{1,100}\/[a-z0-9._-]{1,100}#(?:pr)?[1-9][0-9]*$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EVENT_ID = /^(?:[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const DECIMAL = /^[1-9][0-9]{0,9}$/;
const PAGE = /^[1-9][0-9]{0,2}$/;
const CURSOR = /^[A-Za-z0-9_-]{1,600}\.[A-Za-z0-9_-]{1,100}$/;

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

export interface AuditDeps {
  config: StatusAuthConfig;
  sessions: Pick<StatusSessions, 'generation'>;
  snapshot: () => AuditSnapshot;
  now: () => number;
}

export interface AuditRequest extends StatusAuthInput {
  method: string;
  pathname: string;
  search: string;
}

export interface AuditResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

interface Filter {
  repository?: string;
  from?: number;
  to?: number;
  correlation?: string;
}

function fail(status: number, error: string): AuditResponse {
  return { status, headers: { ...JSON_HEADERS }, body: JSON.stringify({ error }) };
}

// Only fixed codes and the closed field names reach a response, never a value that the client sent.
function readQuery(search: string, allowed: readonly string[]): Map<string, string> | null {
  const params = new URLSearchParams(search);
  const values = new Map<string, string>();
  for (const key of new Set(params.keys())) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1) return null;
    values.set(key, params.get(key) ?? '');
  }
  return values;
}

function utcMillis(value: string): number | null {
  if (!UTC_TIME.test(value)) return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? millis : null;
}

// The filter every page is bound to: a cursor from one filter cannot be replayed against another.
function filterDigest(filter: Filter, limit: number): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        filter.repository ?? null,
        filter.from ?? null,
        filter.to ?? null,
        filter.correlation ?? null,
        limit,
      ]),
    )
    .digest('hex');
}

// The cursor key comes from the status token, so signing needs no new setting. A cursor is only a position; it grants nothing.
function signCursor(payload: object, token: string): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const mac = createHmac(
    'sha256',
    createHash('sha256')
      .update('audit-cursor:' + token)
      .digest(),
  )
    .update(body)
    .digest('base64url');
  return body + '.' + mac;
}

function openCursor(cursor: string, token: string): Record<string, unknown> | null {
  if (!CURSOR.test(cursor)) return null;
  const [body, mac] = cursor.split('.');
  const expected = createHmac(
    'sha256',
    createHash('sha256')
      .update('audit-cursor:' + token)
      .digest(),
  )
    .update(body)
    .digest();
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null;
  } catch {
    return null;
  }
}

function matches(event: AuditEvent, filter: Filter): boolean {
  if (filter.repository !== undefined && event.repository !== filter.repository) return false;
  if (filter.correlation !== undefined && event.correlationId !== filter.correlation) return false;
  const at = Date.parse(event.occurredAt);
  if (filter.from !== undefined && at < filter.from) return false;
  if (filter.to !== undefined && at > filter.to) return false;
  return true;
}

// Gap markers are bounded, so the ones that concern the filtered repository (and the global ones) are returned with every page.
function gapsFor(gaps: AuditGap[], filter: Filter): AuditGap[] {
  if (filter.repository === undefined) return gaps;
  return gaps.filter((gap) => gap.repository === undefined || gap.repository === filter.repository);
}

function parseFilter(query: Map<string, string>): { filter: Filter } | AuditResponse {
  const filter: Filter = {};
  if (query.has('repository')) {
    const repository = (query.get('repository') ?? '').toLowerCase();
    if (!REPOSITORY.test(repository)) return fail(400, 'invalid_repository');
    filter.repository = repository;
  }
  if (query.has('from')) {
    const from = utcMillis(query.get('from') ?? '');
    if (from === null) return fail(400, 'invalid_from');
    filter.from = from;
  }
  if (query.has('to')) {
    const to = utcMillis(query.get('to') ?? '');
    if (to === null) return fail(400, 'invalid_to');
    filter.to = to;
  }
  if (filter.from !== undefined && filter.to !== undefined && filter.from > filter.to)
    return fail(400, 'invalid_range');
  if (query.has('correlation')) {
    const correlation = (query.get('correlation') ?? '').toLowerCase();
    if (!CORRELATION.test(correlation)) return fail(400, 'invalid_correlation');
    filter.correlation = correlation;
  }
  return { filter };
}

function parseLimit(query: Map<string, string>): number | AuditResponse {
  if (!query.has('limit')) return AUDIT_DEFAULT_PAGE;
  const raw = query.get('limit') ?? '';
  if (!PAGE.test(raw) || Number(raw) > AUDIT_MAX_PAGE) return fail(400, 'invalid_limit');
  return Number(raw);
}

// One page of events after the cursor's sequence, bounded by the high water the first page saw, so events appended later never shift it.
// Returns a response to send, or the page to send with the cursor for the next one.
function page(
  snapshot: AuditSnapshot,
  filter: Filter,
  limit: number,
  cursor: string | undefined,
  token: string,
): { events: AuditEvent[]; highWater: number; next: string | null } | AuditResponse {
  const digest = filterDigest(filter, limit);
  let after = 0;
  let highWater = snapshot.highWaterSequence;
  if (cursor !== undefined) {
    const payload = openCursor(cursor, token);
    if (!payload || payload.v !== 1 || payload.f !== digest) return fail(400, 'invalid_cursor');
    if (!Number.isSafeInteger(payload.s) || !Number.isSafeInteger(payload.h)) return fail(400, 'invalid_cursor');
    after = payload.s as number;
    highWater = payload.h as number;
    // Events between the cursor and the retained window were pruned: the page would silently skip them.
    if (after + 1 < snapshot.retainedFromSequence) return fail(409, 'cursor_expired');
    if (highWater > snapshot.highWaterSequence) return fail(409, 'cursor_stale');
  }
  const selected = snapshot.events
    .filter((event) => event.sequence > after && event.sequence <= highWater && matches(event, filter))
    .sort((a, b) => a.sequence - b.sequence);
  const events = selected.slice(0, limit);
  const more = selected.length > limit;
  const last = events.length ? events[events.length - 1].sequence : after;
  const next = more ? signCursor({ v: 1, s: last, h: highWater, f: digest }, token) : null;
  return { events, highWater, next };
}

function isResponse(value: unknown): value is AuditResponse {
  return typeof value === 'object' && value !== null && 'status' in value && 'body' in value;
}

const LIST_PARAMS = ['repository', 'from', 'to', 'correlation', 'limit', 'cursor'] as const;

// One page of the timeline for the request's query, or the response that refuses it. The snapshot is read once per request.
function listPage(
  deps: AuditDeps,
  request: AuditRequest,
  token: string,
):
  | { snapshot: AuditSnapshot; filter: Filter; events: AuditEvent[]; highWater: number; next: string | null }
  | AuditResponse {
  const query = readQuery(request.search, LIST_PARAMS);
  if (!query) return fail(400, 'invalid_query');
  const parsed = parseFilter(query);
  if (isResponse(parsed)) return parsed;
  const limit = parseLimit(query);
  if (typeof limit !== 'number') return limit;
  const snapshot = deps.snapshot();
  const result = page(snapshot, parsed.filter, limit, query.get('cursor'), token);
  if (isResponse(result)) return result;
  return { snapshot, filter: parsed.filter, events: result.events, highWater: result.highWater, next: result.next };
}

/**
 * Answers a request under /api/audit, or returns undefined for any other path so the caller goes on. Every answer is decided here,
 * before the audit is read: the auth check, the query and the cursor are validated first, and a failed read returns a fixed code.
 */
export function answerAudit(deps: AuditDeps, request: AuditRequest): AuditResponse | undefined {
  if (request.pathname !== '/api/audit' && !request.pathname.startsWith('/api/audit/')) return undefined;
  if (request.method !== 'GET')
    return { ...fail(405, 'method_not_allowed'), headers: { ...JSON_HEADERS, allow: 'GET' } };
  // Without a token the audit is closed, whatever STATUS_PUBLIC says: public status never reads the timeline.
  if (!deps.config.statusToken) return fail(403, 'audit_closed');
  const token = deps.config.statusToken;
  const decision = decideStatusAccess(
    { statusToken: token, statusPublic: false, statusCookieSecure: deps.config.statusCookieSecure },
    request,
    deps.sessions,
    deps.now(),
  );
  if (!decision.allowed)
    return { status: decision.status, headers: { ...decision.headers }, body: JSON.stringify(decision.body) };
  const cookieHeaders: Record<string, string> = decision.setCookie ? { 'set-cookie': decision.setCookie } : {};

  if (request.pathname === '/api/audit' || request.pathname === '/api/audit/export') {
    const answer = listPage(deps, request, token);
    if (isResponse(answer)) return { ...answer, headers: { ...answer.headers, ...cookieHeaders } };
    if (request.pathname === '/api/audit') {
      const body = {
        events: answer.events,
        gaps: gapsFor(answer.snapshot.gaps, answer.filter),
        retainedFromSequence: answer.snapshot.retainedFromSequence,
        highWaterSequence: answer.highWater,
        nextCursor: answer.next,
      };
      return { status: 200, headers: { ...JSON_HEADERS, ...cookieHeaders }, body: JSON.stringify(body) };
    }
    const headers: Record<string, string> = {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'content-disposition': 'attachment; filename="forgehands-audit.ndjson"',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...cookieHeaders,
    };
    if (answer.next !== null) headers['x-next-cursor'] = answer.next;
    const lines = answer.events.map((event) => JSON.stringify(event)).join('\n');
    return { status: 200, headers, body: lines ? lines + '\n' : '' };
  }

  if (request.pathname === '/api/audit/replay') return replay(deps, request, cookieHeaders);
  return fail(404, 'not_found');
}

// The state of one ticket as the retained evidence shows it at an event or a UTC time. Read-only: nothing is restored or sent anywhere.
function replay(deps: AuditDeps, request: AuditRequest, cookieHeaders: Record<string, string>): AuditResponse {
  const query = readQuery(request.search, ['repository', 'issue', 'as_of_event', 'as_of']);
  if (!query) return fail(400, 'invalid_query');
  const repository = (query.get('repository') ?? '').toLowerCase();
  const issue = query.get('issue') ?? '';
  if (!REPOSITORY.test(repository) || !DECIMAL.test(issue)) return fail(400, 'invalid_selector');
  if (query.has('as_of_event') && query.has('as_of')) return fail(400, 'invalid_selector');
  const selector: { repository: string; issue: number; asOfEventId?: string; asOf?: string } = {
    repository,
    issue: Number(issue),
  };
  if (query.has('as_of_event')) {
    const eventId = query.get('as_of_event') ?? '';
    if (!EVENT_ID.test(eventId)) return fail(400, 'invalid_selector');
    selector.asOfEventId = eventId;
  }
  if (query.has('as_of')) {
    const asOf = query.get('as_of') ?? '';
    if (utcMillis(asOf) === null) return fail(400, 'invalid_selector');
    selector.asOf = asOf;
  }
  const result = projectAudit(deps.snapshot(), selector);
  if (result.kind === 'not_found') return { ...fail(404, 'not_found'), headers: { ...JSON_HEADERS, ...cookieHeaders } };
  return { status: 200, headers: { ...JSON_HEADERS, ...cookieHeaders }, body: JSON.stringify(result) };
}
