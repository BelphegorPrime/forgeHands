/** Values and validation for the shared decision contract. */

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

// Validators are exercised through the exported request and record parsers.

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
 * returning null on any violation. Unknown keys are dropped; options and
 * evidence items are copied key by key. Optional keys absent in the input stay
 * absent in the output (no undefined keys are written).
 */
export function parseDecisionRequest(value: unknown): DecisionRequest | null {
  try {
    if (!isRecord(value)) return null;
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

    if (
      id === undefined ||
      branch === undefined ||
      scope === undefined ||
      policyVersion === undefined ||
      reason === undefined ||
      provenance === undefined
    )
      return null;

    if (typeof kind !== 'string' || !WRITABLE_DECISION_KINDS.includes(kind as DecisionKind)) return null;

    if (repository === undefined || !REPOSITORY.test(repository)) return null;

    if (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue <= 0) return null;

    if (pull !== undefined && (typeof pull !== 'number' || !Number.isSafeInteger(pull) || pull <= 0)) return null;

    if (typeof head !== 'string' || !HEAD.test(head)) return null;

    if (!Array.isArray(evidence)) return null;
    const parsedEvidence: DecisionEvidenceRef[] = [];
    for (const item of evidence) {
      const parsed = parseEvidence(item);
      if (parsed === null) return null;
      parsedEvidence.push(parsed);
    }

    if (!Array.isArray(options) || options.length < MIN_OPTIONS || options.length > MAX_OPTIONS) return null;
    const parsedOptions: DecisionOption[] = [];
    const seenOptionIds = new Set<string>();
    for (const item of options) {
      const parsed = parseOption(item);
      if (parsed === null) return null;
      if (seenOptionIds.has(parsed.id)) return null;
      seenOptionIds.add(parsed.id);
      parsedOptions.push(parsed);
    }

    if (recommended === undefined || !seenOptionIds.has(recommended)) return null;

    if (risk !== 'low' && risk !== 'medium' && risk !== 'high') return null;

    let confidenceOut: number | undefined;
    if (confidence !== undefined) {
      if (typeof confidence !== 'number' || Number.isNaN(confidence) || confidence < 0 || confidence > 1) return null;
      confidenceOut = confidence;
    }

    let rationaleOut: string | undefined;
    if (rationale !== undefined) {
      if (typeof rationale !== 'string') return null;
      rationaleOut = rationale;
    }

    if (!isIso(createdAt) || !isIso(expiresAt)) return null;
    if (Date.parse(expiresAt) <= Date.parse(createdAt)) return null;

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
    return result;
  } catch {
    return null;
  }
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
export function parseDecisionRecord(value: unknown): DecisionRecord | null {
  try {
    const request = parseDecisionRequest(value);
    if (!request || !isRecord(value)) return null;
    const { version, status } = value;
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return null;
    if (!DECISION_STATUSES.includes(status as DecisionStatus)) return null;
    const continuation = parseContinuation(value.continuation, request.id);
    if (!continuation) return null;
    const rawResolution = value.resolution;
    if (rawResolution === undefined) return { ...request, version, status: status as DecisionStatus, continuation };
    if (status === 'pending') return null;
    const resolution = parseResolution(rawResolution, request.options);
    if (!resolution) return null;
    return { ...request, version, status: status as DecisionStatus, resolution, continuation };
  } catch {
    return null;
  }
}
