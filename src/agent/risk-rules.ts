// Deterministic risk rules: a pure reducer from a policy and a changed-file set to the strictest gates that apply. It reads no forge,
// writes no label and carries no prose; callers turn the assessment into existing mechanisms (named checks, security review, human).
import { type Decoder, decodeIssue } from '../utils/decoder.ts';
import { globToRegExp } from '../utils/glob.ts';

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
export type RiskAssessment = {
  policyRevision: string;
  diff: { head: string; mergeBase: string } | null;
  severity: RiskSeverity | 'unknown';
  matchedRuleIds: string[];
  gates: RiskGateSet;
};

const SEVERITIES = ['low', 'elevated', 'high'] as const;
const KINDS = ['added', 'modified', 'deleted', 'renamed'] as const;

export const decodeRiskSeverity: Decoder<RiskSeverity> = (value) =>
  (SEVERITIES as readonly unknown[]).includes(value)
    ? { ok: true, value: value as RiskSeverity }
    : decodeIssue('unexpected_value');

export const decodeRiskKinds: Decoder<RiskChangeKind[]> = (value) =>
  Array.isArray(value) && value.length > 0 && value.every((kind) => (KINDS as readonly unknown[]).includes(kind))
    ? { ok: true, value }
    : decodeIssue('invalid_format');

const decodeCompiledRiskPaths: Decoder<RegExp[]> = (value) =>
  Array.isArray(value) && value.length > 0 && value.every((path) => path instanceof RegExp)
    ? { ok: true, value }
    : decodeIssue('invalid_format');

const RANK: Record<RiskSeverity | 'unknown', number> = { low: 0, elevated: 1, high: 2, unknown: 3 };

function sortedUnique(names: Iterable<string>): string[] {
  return [...new Set(names)].sort();
}

// A rule that would match everything (no selector) or nothing (an empty selector group) is a policy mistake; refusing it keeps a typo from silently dropping a gate.
export function validateRiskRule(rule: RiskRule): void {
  if (typeof rule.id !== 'string' || !rule.id) throw new Error('risk rule needs an id');
  if (!decodeRiskSeverity(rule.severity).ok)
    throw new Error(`risk rule ${rule.id}: severity must be low, elevated or high`);
  const { paths, kinds, min_changed_files: min } = rule;
  if (paths === undefined && kinds === undefined && min === undefined)
    throw new Error(`risk rule ${rule.id}: needs at least one selector`);
  if (paths !== undefined && !decodeCompiledRiskPaths(paths).ok)
    throw new Error(`risk rule ${rule.id}: paths must be a non-empty list of compiled globs`);
  if (kinds !== undefined && !decodeRiskKinds(kinds).ok)
    throw new Error(`risk rule ${rule.id}: kinds must be a non-empty list of added, modified, deleted or renamed`);
  if (min !== undefined && (!Number.isInteger(min) || min < 1))
    throw new Error(`risk rule ${rule.id}: min_changed_files must be a positive integer`);
}

// Compiles the glob strings of a rule written in configuration into the form assessRisk takes.
export function compileRiskRule(input: Omit<RiskRule, 'paths'> & { paths?: string[] }): RiskRule {
  const { paths, ...rest } = input;
  const rule: RiskRule = { ...rest, ...(paths === undefined ? {} : { paths: paths.map(globToRegExp) }) };
  validateRiskRule(rule);
  return rule;
}

function ruleMatches(rule: RiskRule, changes: RiskChange[]): boolean {
  const { kinds, min_changed_files: min } = rule;
  // A global or sticky RegExp keeps a lastIndex between test() calls, which would make the result depend on call order.
  const paths = rule.paths?.map((p) => new RegExp(p.source, p.flags.replace(/[gy]/g, '')));
  if (
    paths &&
    !changes.some((c) => paths.some((p) => p.test(c.path) || (c.previousPath !== undefined && p.test(c.previousPath))))
  )
    return false;
  if (kinds && !changes.some((c) => kinds.includes(c.kind))) return false;
  if (min !== undefined && changes.length < min) return false;
  return true;
}

// The greatest severity wins, but the gates of every matching rule are unioned, so a lower-severity match never erases a requirement.
// An unknown diff is never low: nothing is known about it, so a human decides.
export function assessRisk(policy: RiskPolicy, diff: RiskDiff): RiskAssessment {
  for (const rule of policy.rules) validateRiskRule(rule);
  if (diff.status !== 'complete') {
    return {
      policyRevision: policy.revision,
      diff: null,
      severity: 'unknown',
      matchedRuleIds: [],
      gates: { requiredChecks: [], migrationProofChecks: [], securityReview: false, human: true },
    };
  }
  const matched = policy.rules.filter((rule) => ruleMatches(rule, diff.changes));
  let severity: RiskSeverity = 'low';
  for (const rule of matched) if (RANK[rule.severity] > RANK[severity]) severity = rule.severity;
  return {
    policyRevision: policy.revision,
    diff: { head: diff.head, mergeBase: diff.mergeBase },
    severity,
    matchedRuleIds: sortedUnique(matched.map((rule) => rule.id)),
    gates: {
      requiredChecks: sortedUnique(matched.flatMap((rule) => rule.gates?.requiredChecks ?? [])),
      migrationProofChecks: sortedUnique(matched.flatMap((rule) => rule.gates?.migrationProofChecks ?? [])),
      securityReview: severity !== 'low' || matched.some((rule) => rule.gates?.securityReview === true),
      human: severity === 'high' || matched.some((rule) => rule.gates?.human === true),
    },
  };
}
