// POST /api/decisions/resolve: the operator's answer to a decision over the control bearer. The route exists only with DECISION_INBOX=1 on
// Forgejo and a CONTROL_TOKEN; the bearer check is the one of the priority route (hasBearerToken, constant time). The body is answered by
// the same service that a HUMAN_LOGIN comment uses (DecisionWorkflow.resolve), with the server-derived actor control_token. Browsers are
// refused: a request with an Origin, or a cross-site Fetch Metadata, is 403, and no CORS is ever offered for this mutation.
import { DECISION_OPTIONS, type DecisionChoice, type ResolveOutcome } from '../agent/decision-workflow.ts';
import type { DirectConfig } from '../types.ts';
import { projectDecision } from './decision-inbox.ts';

export const RESOLVE_BODY_LIMIT = 4096;
export const RESOLVE_REASON_MAX = 500;
const FIELDS = ['id', 'expectedVersion', 'option', 'reason'] as const;
// Only the closed field names and fixed codes reach a response; a value of the request is never echoed.

export interface ResolveResponse {
  status: number;
  body: Record<string, unknown>;
}

export type ResolveBody =
  | { ok: true; input: { id: string; expectedVersion: number; option: DecisionChoice; reason: string } }
  | { ok: false; error: string };

/**
 * Reads the JSON body: exactly the four fields, a positive safe integer version, one of the three options and a trimmed single-line reason.
 * A reason that names a credential (a configured secret, or a bearer word) is refused without being echoed.
 */
export function decodeResolveBody(raw: string, secrets: readonly string[]): ResolveBody {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'invalid_json' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return { ok: false, error: 'invalid_request' };
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== FIELDS.length || !FIELDS.every((key) => keys.includes(key)))
    return { ok: false, error: 'invalid_request' };
  const { id, expectedVersion, option, reason } = record;
  if (typeof id !== 'string' || id.length < 1 || id.length > 200) return { ok: false, error: 'invalid_request' };
  if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
    return { ok: false, error: 'invalid_request' };
  if (typeof option !== 'string' || !(DECISION_OPTIONS as readonly string[]).includes(option))
    return { ok: false, error: 'invalid_request' };
  if (typeof reason !== 'string') return { ok: false, error: 'invalid_request' };
  const trimmed = reason.trim();
  if (trimmed.length < 1 || trimmed.length > RESOLVE_REASON_MAX || /[\u0000-\u001f\u007f]/.test(trimmed))
    return { ok: false, error: 'invalid_request' };
  if (/bearer\s/i.test(trimmed) || secrets.some((secret) => secret.length >= 8 && trimmed.includes(secret)))
    return { ok: false, error: 'reason_refused' };
  return { ok: true, input: { id, expectedVersion, option: option as DecisionChoice, reason: trimmed } };
}

/** Browsers are not the operator's client here: any Origin, or a cross-site or same-site Fetch Metadata, is refused. */
export function browserRequest(headers: { origin?: string; 'sec-fetch-site'?: string }): boolean {
  if (headers.origin !== undefined) return true;
  const site = headers['sec-fetch-site'];
  return site === 'cross-site' || site === 'same-site';
}

/** The HTTP answer of one resolve outcome: 200 with the sanitized decision, 409 for a conflict, replay or safe block, 503 when not persisted. */
export function resolveResponse(config: DirectConfig, outcome: ResolveOutcome, now: number): ResolveResponse {
  if (outcome.outcome === 'accepted') {
    return { status: 200, body: { decision: projectDecision(config, outcome.record, now) } };
  }
  if (outcome.outcome === 'not_found') return { status: 404, body: { error: 'not_found' } };
  if (outcome.outcome === 'invalid') return { status: 400, body: { error: 'invalid_request' } };
  if (outcome.outcome === 'unavailable') return { status: 503, body: { error: 'not_persisted' } };
  if (outcome.outcome === 'duplicate') return { status: 409, body: { error: 'replay' } };
  const reason = 'reason' in outcome ? outcome.reason : outcome.outcome;
  return { status: 409, body: { error: outcome.outcome, reason } };
}
