/** Values and validation for the shared decision contract. */

import { type Decoder, decodeIssue } from '../utils/decoder.ts';

export const WRITABLE_DECISION_KINDS = ['retry_handback'] as const;
export type DecisionKind = (typeof WRITABLE_DECISION_KINDS)[number];

export type DecisionStatus = 'pending' | 'resolved' | 'rejected' | 'deferred' | 'expired' | 'stale';
export const DECISION_STATUSES: readonly DecisionStatus[] = [
  'pending',
  'resolved',
  'rejected',
  'deferred',
  'expired',
  'stale',
];

// A server-bound reference, never free text from the forge.
export interface DecisionEvidenceRef {
  type: string;
  id: string;
  sha?: string;
}

export interface DecisionOption {
  id: string;
  label: string;
  consequence: string;
}

export interface DecisionRequest {
  id: string;
  kind: DecisionKind;
  /** `owner/repo` */
  repository: string;
  issue: number;
  pull?: number;
  branch: string;
  /** Full 40 or 64 hex sha */
  head: string;
  evidence: DecisionEvidenceRef[];
  scope: string;
  options: DecisionOption[];
  /** An option id */
  recommended: string;
  risk: 'low' | 'medium' | 'high';
  policyVersion: string;
  reason: string;
  provenance: string;
  confidence?: number;
  rationale?: string;
  /** ISO UTC */
  createdAt: string;
  /** ISO UTC */
  expiresAt: string;
}

export type DecisionActor = { type: 'control_token' } | { type: 'forge_human'; login: string };

export interface DecisionResolutionInput {
  id: string;
  expectedVersion: number;
  option: string;
  reason: string;
}

export interface DecisionResolution {
  option: string;
  reason: string;
  actor: DecisionActor;
  resolvedAt: string;
  audit?: string;
}

export interface DecisionContinuation {
  key: string;
  state: 'none' | 'claimed' | 'resumed' | 'failed';
  jobId?: string;
  updatedAt?: string;
}

export const decisionContinuationKey = (id: string): string => 'decision:' + id;

// A resolved record may still carry continuation state 'none'; the two are independent.
export interface DecisionRecord extends DecisionRequest {
  version: number;
  status: DecisionStatus;
  resolution?: DecisionResolution;
  continuation: DecisionContinuation;
}

const REPOSITORY = /^[^/\s]+\/[^/\s]+$/;
const HEAD = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const MIN_OPTIONS = 1;
const MAX_OPTIONS = 10;

// The legacy parsers adapt the decoder result to their nullable API.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Canonical Z UTC form only: Date.parse must succeed and round-trip through toISOString.
function isIso(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (Number.isNaN(Date.parse(value))) return false;
  return new Date(value).toISOString() === value;
}

// Non-empty string or undefined: absent optional keys stay absent.
function str(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length < 1) return undefined;
  return value;
}

function parseOption(value: unknown): DecisionOption | null {
  if (!isRecord(value)) return null;
  const id = str(value.id);
  const label = str(value.label);
  const consequence = str(value.consequence);
  if (id === undefined || label === undefined || consequence === undefined) return null;
  return { id, label, consequence };
}

function parseEvidence(value: unknown): DecisionEvidenceRef | null {
  if (!isRecord(value)) return null;
  const type = str(value.type);
  const id = str(value.id);
  if (type === undefined || id === undefined) return null;
  const shaValue = value.sha;
  let sha: string | undefined;
  if (shaValue === undefined) {
    sha = undefined;
  } else if (typeof shaValue === 'string' && shaValue.length > 0) {
    sha = shaValue;
  } else {
    return null;
  }
  const result: DecisionEvidenceRef = { type, id };
  if (sha !== undefined) result.sha = sha;
  return result;
}

/**
 * Parses a DecisionRequest from untrusted input, keeping only known keys and
 * rejecting any violation. Unknown keys are dropped; options and
 * evidence items are copied key by key. Optional keys absent in the input stay
 * absent in the output (no undefined keys are written).
 */
export const decodeDecisionRequest: Decoder<DecisionRequest> = (value) => {
  try {
    if (!isRecord(value)) return decodeIssue('invalid_type');
    const input = value as Record<string, unknown>;

    const id = str(input.id);
    const kind = input.kind;
    const repository = str(input.repository);
    const issue = input.issue;
    const pull = input.pull;
    const branch = str(input.branch);
    const head = input.head;
    const evidence = input.evidence;
    const scope = str(input.scope);
    const options = input.options;
    const recommended = str(input.recommended);
    const risk = input.risk;
    const policyVersion = str(input.policyVersion);
    const reason = str(input.reason);
    const provenance = str(input.provenance);
    const confidence = input.confidence;
    const rationale = input.rationale;
    const createdAt = input.createdAt;
    const expiresAt = input.expiresAt;

    if (id === undefined) return decodeIssue('invalid_format', ['id']);
    if (branch === undefined) return decodeIssue('invalid_format', ['branch']);
    if (scope === undefined) return decodeIssue('invalid_format', ['scope']);
    if (policyVersion === undefined) return decodeIssue('invalid_format', ['policyVersion']);
    if (reason === undefined) return decodeIssue('invalid_format', ['reason']);
    if (provenance === undefined) return decodeIssue('invalid_format', ['provenance']);
    if (typeof kind !== 'string' || !WRITABLE_DECISION_KINDS.includes(kind as DecisionKind))
      return decodeIssue('unexpected_value', ['kind']);
    if (repository === undefined || !REPOSITORY.test(repository)) return decodeIssue('invalid_format', ['repository']);
    if (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue <= 0)
      return decodeIssue('invalid_format', ['issue']);
    if (pull !== undefined && (typeof pull !== 'number' || !Number.isSafeInteger(pull) || pull <= 0))
      return decodeIssue('invalid_format', ['pull']);
    if (typeof head !== 'string' || !HEAD.test(head)) return decodeIssue('invalid_format', ['head']);

    if (!Array.isArray(evidence)) return decodeIssue('invalid_type', ['evidence']);
    const parsedEvidence: DecisionEvidenceRef[] = [];
    for (const item of evidence) {
      const parsed = parseEvidence(item);
      if (parsed === null) return decodeIssue('invalid_format', ['evidence', parsedEvidence.length]);
      parsedEvidence.push(parsed);
    }

    if (!Array.isArray(options)) return decodeIssue('invalid_type', ['options']);
    if (options.length < MIN_OPTIONS || options.length > MAX_OPTIONS) return decodeIssue('invalid_format', ['options']);
    const parsedOptions: DecisionOption[] = [];
    const seenOptionIds = new Set<string>();
    for (const item of options) {
      const parsed = parseOption(item);
      if (parsed === null) return decodeIssue('invalid_format', ['options', parsedOptions.length]);
      if (seenOptionIds.has(parsed.id)) return decodeIssue('unexpected_value', ['options', parsedOptions.length, 'id']);
      seenOptionIds.add(parsed.id);
      parsedOptions.push(parsed);
    }

    if (recommended === undefined || !seenOptionIds.has(recommended))
      return decodeIssue('unexpected_value', ['recommended']);
    if (risk !== 'low' && risk !== 'medium' && risk !== 'high') return decodeIssue('unexpected_value', ['risk']);

    let confidenceOut: number | undefined;
    if (confidence !== undefined) {
      if (typeof confidence !== 'number' || Number.isNaN(confidence) || confidence < 0 || confidence > 1)
        return decodeIssue('invalid_format', ['confidence']);
      confidenceOut = confidence;
    }

    let rationaleOut: string | undefined;
    if (rationale !== undefined) {
      if (typeof rationale !== 'string') return decodeIssue('invalid_type', ['rationale']);
      rationaleOut = rationale;
    }

    if (!isIso(createdAt)) return decodeIssue('invalid_format', ['createdAt']);
    if (!isIso(expiresAt)) return decodeIssue('invalid_format', ['expiresAt']);
    if (Date.parse(expiresAt) <= Date.parse(createdAt)) return decodeIssue('unexpected_value', ['expiresAt']);

    const result: DecisionRequest = {
      id,
      kind: kind as DecisionKind,
      repository,
      issue,
      branch,
      head,
      evidence: parsedEvidence,
      scope,
      options: parsedOptions,
      recommended,
      risk,
      policyVersion,
      reason,
      provenance,
      createdAt,
      expiresAt,
    };
    if (confidenceOut !== undefined) result.confidence = confidenceOut;
    if (rationaleOut !== undefined) result.rationale = rationaleOut;
    if (pull !== undefined) result.pull = pull;
    return { ok: true, value: result };
  } catch {
    return decodeIssue('invalid_type');
  }
};

export function parseDecisionRequest(value: unknown): DecisionRequest | null {
  const decoded = decodeDecisionRequest(value);
  return decoded.ok ? decoded.value : null;
}

function parseContinuation(value: unknown, id: string): DecisionContinuation | null {
  if (!isRecord(value)) return null;
  const { key, state, jobId, updatedAt } = value;
  if (key !== decisionContinuationKey(id)) return null;
  if (state !== 'none' && state !== 'claimed' && state !== 'resumed' && state !== 'failed') return null;
  if (jobId !== undefined && str(jobId) === undefined) return null;
  if (updatedAt !== undefined && !isIso(updatedAt)) return null;
  return { key, state, ...(typeof jobId === 'string' && { jobId }), ...(updatedAt !== undefined && { updatedAt }) };
}

function parseActor(value: unknown): DecisionActor | null {
  if (!isRecord(value)) return null;
  if (value.type === 'control_token') return { type: 'control_token' };
  const login = str(value.login);
  return value.type === 'forge_human' && login !== undefined ? { type: 'forge_human', login } : null;
}

function parseResolution(value: unknown, options: DecisionOption[]): DecisionResolution | null {
  if (!isRecord(value)) return null;
  const { option, resolvedAt, audit } = value;
  const reason = str(value.reason);
  const actor = parseActor(value.actor);
  if (typeof option !== 'string' || !options.some(({ id }) => id === option)) return null;
  if (reason === undefined || !actor || !isIso(resolvedAt)) return null;
  if (audit !== undefined && typeof audit !== 'string') return null;
  return { option, reason, actor, resolvedAt, ...(audit !== undefined && { audit }) };
}

// Parsing carries no authority to act on a decision; older resolved rows can lack resolution metadata.
export const decodeDecisionRecord: Decoder<DecisionRecord> = (value) => {
  try {
    const decoded = decodeDecisionRequest(value);
    if (!decoded.ok) return decoded;
    if (!isRecord(value)) return decodeIssue('invalid_type');
    const request = decoded.value;
    const { version, status } = value;
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1)
      return decodeIssue('invalid_format', ['version']);
    if (!DECISION_STATUSES.includes(status as DecisionStatus)) return decodeIssue('unexpected_value', ['status']);
    const continuation = parseContinuation(value.continuation, request.id);
    if (!continuation) return decodeIssue('invalid_format', ['continuation']);
    const rawResolution = value.resolution;
    if (rawResolution === undefined)
      return { ok: true, value: { ...request, version, status: status as DecisionStatus, continuation } };
    if (status === 'pending') return decodeIssue('unexpected_value', ['resolution']);
    const resolution = parseResolution(rawResolution, request.options);
    if (!resolution) return decodeIssue('invalid_format', ['resolution']);
    // Preserve the serialized field order used by existing ledgers.
    return { ok: true, value: { ...request, version, status: status as DecisionStatus, resolution, continuation } };
  } catch {
    return decodeIssue('invalid_type');
  }
};

export function parseDecisionRecord(value: unknown): DecisionRecord | null {
  const decoded = decodeDecisionRecord(value);
  return decoded.ok ? decoded.value : null;
}
