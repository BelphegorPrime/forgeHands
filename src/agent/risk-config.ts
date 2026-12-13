// Parses and validates the optional `risk` object of a MERGE_POLICY entry. Legacy entries (no `risk`)
// must behave exactly as before, so an absent value is `undefined`, never an advisory policy with no rules.
import { createHash } from 'node:crypto';
import { decodePlainConfigObject, decodeStringList } from '../config-decoders.ts';
import type { MergeRule, Route } from '../types.ts';
import { type Decoder, decodeIssue } from '../utils/decoder.ts';
import type { RiskChangeKind, RiskPolicy, RiskRule } from './risk-rules.ts';
import { compileRiskRule, decodeRiskKinds, decodeRiskSeverity } from './risk-rules.ts';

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

function fail(name: string, field: string, text: string): never {
  throw new Error('MERGE_POLICY: risk' + field + ' of ' + name + ': ' + text);
}
function unknownKey(name: string, field: string, value: Record<string, unknown>, allowed: string[]): void {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) fail(name, field, 'unknown key ' + JSON.stringify(key));
}
function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}
function decodeRiskNames(accepted: (item: string) => boolean): Decoder<string[]> {
  return (value) => {
    if (!Array.isArray(value) || !value.length) return decodeIssue('invalid_type');
    const decoded = decodeStringList(value);
    if (!decoded.ok || decoded.value.some((item) => !accepted(item))) return decodeIssue('invalid_format');
    return { ok: true, value: [...decoded.value] };
  };
}

const decodeRiskNameList = decodeRiskNames((item) => !CONTROL.test(item) && Boolean(item.trim()));
const decodeOptionalBoolean: Decoder<boolean | undefined> = (value) =>
  value === undefined || value === true || value === false ? { ok: true, value } : decodeIssue('invalid_type');

function nameList(name: string, field: string, value: unknown, label: string): string[] {
  const decoded = decodeRiskNameList(value);
  if (decoded.ok) return decoded.value;
  if (decoded.issues[0]?.code === 'invalid_type') fail(name, field, label + ' must be a non-empty array of names');
  return fail(name, field, label + ' must be non-empty strings without control characters and not whitespace-only');
}

function boolField(name: string, field: string, value: unknown, label: string): boolean | undefined {
  const decoded = decodeOptionalBoolean(value);
  if (!decoded.ok) fail(name, field, label + ' must be a boolean');
  return decoded.value;
}

export function parseRiskPolicy(
  name: string,
  value: unknown,
  legacy: { deny: string[]; reasons: (string | null)[]; twoKeys: string[] },
): RiskPolicy | undefined {
  if (value === undefined) return undefined;
  const decoded = decodePlainConfigObject(value);
  if (!decoded.ok) fail(name, '', 'must be an object');
  const policy = decoded.value;
  unknownKey(name, '', policy, RISK_KEYS);
  const modeValue = policy.mode === undefined ? 'advisory' : policy.mode;
  if (modeValue !== 'advisory' && modeValue !== 'enforced') fail(name, '.mode', 'must be "advisory" or "enforced"');
  const mode = modeValue as RiskPolicy['mode'];
  if (!Array.isArray(policy.rules)) fail(name, '.rules', 'must be an array');
  let trustedCheckPublishers: string[] = [];
  if (policy.trusted_check_publishers !== undefined) {
    if (!Array.isArray(policy.trusted_check_publishers))
      fail(name, '.trusted_check_publishers', 'must be an array of names');
    const publishers = decodeStringList(policy.trusted_check_publishers);
    if (!publishers.ok || publishers.value.some((item) => !PUBLISHER.test(item)))
      fail(name, '.trusted_check_publishers', 'each entry must match ' + PUBLISHER);
    trustedCheckPublishers = sortedUnique(publishers.value.map((item) => item.toLowerCase()));
  }
  const ids = new Set<string>();
  const rules: RiskRule[] = [];
  const canonicalRules: Record<string, unknown>[] = [];
  for (let i = 0; i < policy.rules.length; i++) {
    const decodedRule = decodePlainConfigObject(policy.rules[i]);
    const field = '.rules[' + i + ']';
    if (!decodedRule.ok) fail(name, field, 'must be an object');
    const raw = decodedRule.value;
    unknownKey(name, field, raw, RULE_KEYS);
    const id = raw.id;
    if (typeof id !== 'string' || !RULE_ID.test(id)) fail(name, field + '.id', 'must match ' + RULE_ID);
    if (ids.has(id as string)) fail(name, field + '.id', 'duplicate risk rule id ' + JSON.stringify(id));
    ids.add(id as string);
    const decodedSeverity = decodeRiskSeverity(raw.severity);
    if (!decodedSeverity.ok) fail(name, field + '.severity', 'must be low, elevated or high');
    const severity = decodedSeverity.value;
    let paths: string[] | undefined;
    if (raw.paths !== undefined) paths = nameList(name, field + '.paths', raw.paths, 'paths');
    let kinds: RiskChangeKind[] | undefined;
    if (raw.kinds !== undefined) {
      if (!Array.isArray(raw.kinds) || !raw.kinds.length) fail(name, field + '.kinds', 'must be a non-empty array');
      const kindsList = decodeStringList(raw.kinds);
      const decodedKinds = kindsList.ok ? decodeRiskKinds(kindsList.value) : kindsList;
      if (!decodedKinds.ok) fail(name, field + '.kinds', 'must be added, modified, deleted or renamed');
      kinds = [...decodedKinds.value];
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
    // A gate set to false is the same as an absent one, so only `true` counts toward the revision.
    if (securityReview === true) canonical.security_review = true;
    if (human === true) canonical.human = true;
    canonicalRules.push(canonical);
  }
  canonicalRules.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  // Legacy deny matching is first match wins, so the order of overlapping patterns decides the reason: keep it, and drop only exact repeats.
  const denyPairs: Array<[string, string | null]> = [];
  const seenDeny = new Set<string>();
  legacy.deny.forEach((pattern, i) => {
    const pair: [string, string | null] = [pattern, legacy.reasons[i] ?? null];
    const key = JSON.stringify(pair);
    if (seenDeny.has(key)) return;
    seenDeny.add(key);
    denyPairs.push(pair);
  });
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
