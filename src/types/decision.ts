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
