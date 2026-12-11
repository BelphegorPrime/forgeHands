// Parses and validates the optional `risk` object of a MERGE_POLICY entry. Legacy entries (no `risk`)
// must behave exactly as before, so an absent value is `undefined`, never an advisory policy with no rules.
import { createHash } from 'node:crypto';
import type { MergeRule, Route } from '../types.ts';
import { compileRiskRule } from './risk-rules.ts';
import type { RiskChangeKind, RiskPolicy, RiskRule, RiskSeverity } from './risk-rules.ts';

const CONTROL = /[\u0000-\u001f\u007f]/;
const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const PUBLISHER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const RISK_KEYS = ['mode', 'rules', 'trusted_check_publishers'];
const RULE_KEYS = [
  'id',
  'severity',
  'paths',
  'kinds',
  'min_changed_files',
  'required_checks',
  'migration_proof_checks',
  'security_review',
  'human',
];
const KINDS: readonly string[] = ['added', 'modified', 'deleted', 'renamed'];
const SEVERITIES: readonly string[] = ['low', 'elevated', 'high'];

function fail(name: string, field: string, text: string): never {
  throw new Error('MERGE_POLICY: risk' + field + ' of ' + name + ': ' + text);
}
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function unknownKey(name: string, field: string, value: Record<string, unknown>, allowed: string[]): void {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) fail(name, field, 'unknown key ' + JSON.stringify(key));
}
function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}
function nameList(name: string, field: string, value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.length) fail(name, field, label + ' must be a non-empty array of names');
  for (const item of value) {
    if (typeof item !== 'string' || !item || CONTROL.test(item) || !item.trim())
      fail(name, field, label + ' must be non-empty strings without control characters and not whitespace-only');
  }
  return [...(value as string[])];
}
function boolField(name: string, field: string, value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (value !== true && value !== false) fail(name, field, label + ' must be a boolean');
  return value;
}

export function parseRiskPolicy(
  name: string,
  value: unknown,
  legacy: { deny: string[]; reasons: (string | null)[]; twoKeys: string[] },
): RiskPolicy | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) fail(name, '', 'must be an object');
  unknownKey(name, '', value, RISK_KEYS);
  const modeValue = value.mode === undefined ? 'advisory' : value.mode;
  if (modeValue !== 'advisory' && modeValue !== 'enforced') fail(name, '.mode', 'must be "advisory" or "enforced"');
  const mode = modeValue as RiskPolicy['mode'];
  if (!Array.isArray(value.rules)) fail(name, '.rules', 'must be an array');
  let trustedCheckPublishers: string[] = [];
  if (value.trusted_check_publishers !== undefined) {
    if (!Array.isArray(value.trusted_check_publishers))
      fail(name, '.trusted_check_publishers', 'must be an array of names');
    for (const item of value.trusted_check_publishers) {
      if (typeof item !== 'string' || !PUBLISHER.test(item))
        fail(name, '.trusted_check_publishers', 'each entry must match ' + PUBLISHER);
    }
    trustedCheckPublishers = sortedUnique(
      (value.trusted_check_publishers as string[]).map((item) => item.toLowerCase()),
    );
  }
  const ids = new Set<string>();
  const rules: RiskRule[] = [];
  const canonicalRules: Record<string, unknown>[] = [];
  for (let i = 0; i < value.rules.length; i++) {
    const raw: unknown = value.rules[i];
    const field = '.rules[' + i + ']';
    if (!isPlainObject(raw)) fail(name, field, 'must be an object');
    unknownKey(name, field, raw, RULE_KEYS);
    const id = raw.id;
    if (typeof id !== 'string' || !RULE_ID.test(id)) fail(name, field + '.id', 'must match ' + RULE_ID);
    if (ids.has(id as string)) fail(name, field + '.id', 'duplicate risk rule id ' + JSON.stringify(id));
    ids.add(id as string);
    if (typeof raw.severity !== 'string' || !SEVERITIES.includes(raw.severity))
      fail(name, field + '.severity', 'must be low, elevated or high');
    const severity = raw.severity as RiskSeverity;
    let paths: string[] | undefined;
    if (raw.paths !== undefined) paths = nameList(name, field + '.paths', raw.paths, 'paths');
    let kinds: RiskChangeKind[] | undefined;
    if (raw.kinds !== undefined) {
      if (!Array.isArray(raw.kinds) || !raw.kinds.length) fail(name, field + '.kinds', 'must be a non-empty array');
      for (const item of raw.kinds)
        if (typeof item !== 'string' || !KINDS.includes(item))
          fail(name, field + '.kinds', 'must be added, modified, deleted or renamed');
      kinds = [...(raw.kinds as RiskChangeKind[])];
    }
    let minChangedFiles: number | undefined;
    if (raw.min_changed_files !== undefined) {
      const min = raw.min_changed_files;
      if (typeof min !== 'number' || !Number.isSafeInteger(min) || min < 1)
        fail(name, field + '.min_changed_files', 'must be a safe integer >= 1');
      minChangedFiles = min;
    }
    const requiredChecks =
      raw.required_checks === undefined
        ? undefined
        : nameList(name, field + '.required_checks', raw.required_checks, 'required_checks');
    const migrationProofChecks =
      raw.migration_proof_checks === undefined
        ? undefined
        : nameList(name, field + '.migration_proof_checks', raw.migration_proof_checks, 'migration_proof_checks');
    const securityReview = boolField(name, field + '.security_review', raw.security_review, 'security_review');
    const human = boolField(name, field + '.human', raw.human, 'human');
    const gates: NonNullable<RiskRule['gates']> = {};
    if (requiredChecks !== undefined) gates.requiredChecks = requiredChecks;
    if (migrationProofChecks !== undefined) gates.migrationProofChecks = migrationProofChecks;
    if (securityReview !== undefined) gates.securityReview = securityReview;
    if (human !== undefined) gates.human = human;
    let compiled: RiskRule;
    try {
      compiled = compileRiskRule({
        id: id as string,
        severity,
        ...(paths === undefined ? {} : { paths }),
        ...(kinds === undefined ? {} : { kinds }),
        ...(minChangedFiles === undefined ? {} : { min_changed_files: minChangedFiles }),
        ...(Object.keys(gates).length ? { gates } : {}),
      });
    } catch (error) {
      fail(name, field, error instanceof Error ? error.message : 'invalid rule');
    }
    rules.push(compiled);
    const canonical: Record<string, unknown> = { id: id as string, severity };
    if (paths !== undefined) canonical.paths = sortedUnique(paths);
    if (kinds !== undefined) canonical.kinds = sortedUnique(kinds);
    if (minChangedFiles !== undefined) canonical.min_changed_files = minChangedFiles;
    if (requiredChecks !== undefined) canonical.required_checks = sortedUnique(requiredChecks);
    if (migrationProofChecks !== undefined) canonical.migration_proof_checks = sortedUnique(migrationProofChecks);
    if (securityReview !== undefined) canonical.security_review = securityReview;
    if (human !== undefined) canonical.human = human;
    canonicalRules.push(canonical);
  }
  canonicalRules.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const denyPairs = legacy.deny.map((pattern, i) => [pattern, legacy.reasons[i] ?? null] as [string, string | null]);
  denyPairs.sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : String(a[1]) < String(b[1]) ? -1 : String(a[1]) > String(b[1]) ? 1 : 0,
  );
  const canonicalObject = {
    mode,
    rules: canonicalRules,
    trusted_check_publishers: trustedCheckPublishers,
    deny: denyPairs,
    two_keys: sortedUnique(legacy.twoKeys),
  };
  const revision = createHash('sha256').update(JSON.stringify(canonicalObject)).digest('hex');
  return { mode, revision, rules, trustedCheckPublishers };
}

// Explain missing prerequisites before refusing enforcement. A complete configuration still cannot activate it.
export function assertRiskStartup(
  policy: Map<string, MergeRule>,
  ctx: { securityReviewers: Set<string> | null; routes: Map<string, Route> },
): void {
  for (const [repository, { risk }] of policy) {
    if (risk?.mode !== 'enforced') continue;
    if (risk.rules.some((rule) => rule.severity !== 'low' || rule.gates?.securityReview === true)) {
      const prefix = 'MERGE_POLICY: risk of ' + repository + ' can request a security review and needs ';
      if (!ctx.securityReviewers?.size) throw new Error(prefix + 'SECURITY_REVIEWERS');
      const sensitive = [...ctx.routes.values()].filter((route) => route.kind === 'sensitive_review');
      if (!sensitive.length) throw new Error(prefix + 'a sensitive_review route');
      if (sensitive.some((route) => !route.forgejoTokenSecret))
        throw new Error(
          prefix +
            '"forgejo_token_secret" on every sensitive_review route, so that the worker cannot sign as the security reviewer',
        );
    }
    const namesChecks = risk.rules.some(
      ({ gates }) => (gates?.requiredChecks?.length ?? 0) > 0 || (gates?.migrationProofChecks?.length ?? 0) > 0,
    );
    if (namesChecks && !risk.trustedCheckPublishers?.length)
      throw new Error(
        'MERGE_POLICY: risk of ' +
          repository +
          ' names checks and needs trusted_check_publishers: the dedicated CI account logins whose check statuses count (never the pull request worker)',
      );
    throw new Error(
      'MERGE_POLICY: risk mode "enforced" of ' + repository + ' is not active yet; set "mode": "advisory" or omit it',
    );
  }
}
