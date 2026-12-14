// Data shapes that the shared types in src/types.ts refer to. Each one is owned by the module that builds it, which re-exports it, so the
// importers keep their paths. Declarations only: no imports and no logic, so this file depends on nothing and nothing cycles through it.

export type RiskMode = 'advisory' | 'enforced';
export type RiskSeverity = 'low' | 'elevated' | 'high';
export type RiskChangeKind = 'added' | 'modified' | 'deleted' | 'renamed';
export type RiskGateSet = {
  requiredChecks: string[];
  migrationProofChecks: string[];
  securityReview: boolean;
  human: boolean;
};
// The gates a rule adds; every field is optional and only ever adds to the result.
export type RiskRuleGates = Partial<RiskGateSet>;
// A rule matches when every selector it supplies matches, so at least one selector is required. `paths` holds compiled globs.
export type RiskRule = {
  id: string;
  severity: RiskSeverity;
  paths?: RegExp[];
  kinds?: RiskChangeKind[];
  min_changed_files?: number;
  gates?: RiskRuleGates;
};
export type RiskPolicy = { mode: RiskMode; revision: string; rules: RiskRule[]; trustedCheckPublishers?: string[] };

export type RiskChange = { path: string; previousPath?: string; kind: RiskChangeKind };
export type RiskDiff =
  | { status: 'complete'; head: string; mergeBase: string; changes: RiskChange[] }
  | { status: 'unknown'; reason: string; readFailure?: 'transport' };

export interface ScenarioResult {
  scenario: string;
  /** The steps held. A failed cleanup does not change it: it is reported in `cleanup` and `cleanup_reason`. */
  ok: boolean;
  /** A wait exhausted its allowance with relevant provider degradation; not a successful scenario. */
  inconclusive?: true;
  started: number;
  finished: number;
  /** The index of the step that failed; null when the scenario held, or when it failed before its first step. */
  failed_step: number | null;
  reason: string | null;
  cleanup: 'ok' | 'failed';
  /** The paths (never contents) that a failed cleanup could not put back, with what it did. Null when the cleanup held. */
  cleanup_reason: string | null;
  /** A difference the run did not cause and the cleanup left alone (a path the run did not touch); the cleanup still counts as ok. */
  cleanup_note: string | null;
  /** What the run started, per ticket, read from the ledger after the cleanup: every run and its origin (see TicketRun.why). Runs beyond the
   * first one are allowed (a hand-back escalation, a delivery retry) and are reported here, not failed. Null when the ledger has nothing. */
  notes: string | null;
}

export interface HotfixWorkerBinding {
  repository: string;
  issue: number;
  commentId: number;
  authorizedBy: string;
  branch: string;
  baseSha: string;
  baseTag: string;
  nextVersion: string;
}

export interface ReleasePlanReview {
  digest: string;
  nonce: string;
}
