/** Constants and interfaces of the decision contract (slice 1/3 of #607). No validator yet. */

export const WRITABLE_DECISION_KINDS = ['retry_handback'] as const;
export type DecisionKind = (typeof WRITABLE_DECISION_KINDS)[number];

export type DecisionStatus = 'pending' | 'resolved' | 'rejected' | 'deferred' | 'expired' | 'stale';
export const DECISION_STATUSES: readonly DecisionStatus[] = ['pending', 'resolved', 'rejected', 'deferred', 'expired', 'stale'];

// A server-bound reference, never free text from the forge.
export interface DecisionEvidenceRef { type: string; id: string; sha?: string }

export interface DecisionOption { id: string; label: string; consequence: string }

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

export interface DecisionResolutionInput { id: string; expectedVersion: number; option: string; reason: string }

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

// ---- Private validator helpers (slice 2/3 of #607). Not exported. ----

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isIso(v: unknown): boolean {
  return typeof v === 'string'
    && !Number.isNaN(Date.parse(v))
    && new Date(v).toISOString() === v;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function parseOption(v: unknown): DecisionOption | null {
  if (!isRecord(v)) return null;
  const id = str(v.id);
  const label = str(v.label);
  const consequence = str(v.consequence);
  if (id === undefined || label === undefined || consequence === undefined) return null;
  return { id, label, consequence };
}

function parseEvidence(v: unknown): DecisionEvidenceRef | null {
  if (!isRecord(v)) return null;
  const type = str(v.type);
  const id = str(v.id);
  if (type === undefined || id === undefined) return null;
  const out: DecisionEvidenceRef = { type, id };
  const sha = str(v.sha);
  if (sha !== undefined) out.sha = sha;
  return out;
}

// Pure validator: returns a new DecisionRequest with only known keys, or null on any violation.
export function parseDecisionRequest(value: unknown): DecisionRequest | null {
  if (!isRecord(value)) return null;
  const v = value as Record<string, unknown>;

  const id = str(v.id);
  const kind = str(v.kind) as DecisionKind | undefined;
  const repository = str(v.repository);
  const scope = str(v.scope);
  const branch = str(v.branch);
  const policyVersion = str(v.policyVersion);
  const reason = str(v.reason);
  const provenance = str(v.provenance);

  if (id === undefined || kind === undefined || repository === undefined
    || scope === undefined || branch === undefined || policyVersion === undefined
    || reason === undefined || provenance === undefined) return null;

  if (!WRITABLE_DECISION_KINDS.includes(kind as DecisionKind)) return null;

  const repoRe = /^[^/\s]+\/[^/\s]+$/;
  if (!repoRe.test(repository)) return null;

  const issue = v.issue;
  if (typeof issue !== 'number' || !Number.isInteger(issue) || issue <= 0 || Number.isNaN(issue)) return null;

  const pull = v.pull;
  if (pull !== undefined && (typeof pull !== 'number' || !Number.isInteger(pull) || pull <= 0 || Number.isNaN(pull))) return null;

  const head = str(v.head);
  if (head === undefined) return null;
  if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) return null;

  const evidenceRaw = v.evidence;
  if (!Array.isArray(evidenceRaw)) return null;
  const evidence: DecisionEvidenceRef[] = [];
  for (const e of evidenceRaw) {
    const parsed = parseEvidence(e);
    if (parsed === null) return null;
    evidence.push(parsed);
  }

  const optionsRaw = v.options;
  if (!Array.isArray(optionsRaw)) return null;
  if (optionsRaw.length < 1 || optionsRaw.length > 10) return null;
  const options: DecisionOption[] = [];
  const seenIds = new Set<string>();
  for (const o of optionsRaw) {
    const parsed = parseOption(o);
    if (parsed === null) return null;
    if (seenIds.has(parsed.id)) return null;
    seenIds.add(parsed.id);
    options.push(parsed);
  }

  const recommended = str(v.recommended);
  if (recommended === undefined || !seenIds.has(recommended)) return null;

  const risk = str(v.risk);
  if (risk === undefined || (risk !== 'low' && risk !== 'medium' && risk !== 'high')) return null;

  const confidence = v.confidence;
  if (confidence !== undefined) {
    if (typeof confidence !== 'number' || Number.isNaN(confidence) || confidence < 0 || confidence > 1) return null;
  }

  const rationaleRaw = v.rationale;
  if (rationaleRaw !== undefined && typeof rationaleRaw !== 'string') return null;

  const createdAt = str(v.createdAt);
  if (createdAt === undefined || !isIso(createdAt)) return null;

  const expiresAt = str(v.expiresAt);
  if (expiresAt === undefined || !isIso(expiresAt)) return null;

  if (Date.parse(expiresAt) <= Date.parse(createdAt)) return null;

  const out: DecisionRequest = {
    id, kind, repository, issue, branch, head,
    evidence, scope, options, recommended, risk, policyVersion, reason, provenance,
    createdAt, expiresAt,
  };
  if (pull !== undefined) out.pull = pull;
  if (confidence !== undefined) out.confidence = confidence;
  if (rationaleRaw !== undefined) out.rationale = rationaleRaw;
  return out;
}
