import assert from 'node:assert/strict';
import test from 'node:test';
import { assessRisk, compileRiskRule } from '../src/agent/risk-rules.ts';
import type { RiskChange, RiskChangeKind, RiskDiff, RiskPolicy } from '../src/agent/risk-rules.ts';

// Test rules only: these are fixtures for the reducer, not production path lists.
const RULES = [
  compileRiskRule({
    id: 'iam',
    severity: 'high',
    paths: ['src/auth/**', 'infra/iam/**'],
    gates: { requiredChecks: ['ci/security'] },
  }),
  compileRiskRule({
    id: 'ci-config',
    severity: 'elevated',
    paths: ['.forgejo/workflows/*', 'deploy/*.yaml'],
    gates: { requiredChecks: ['ci/config-lint'] },
  }),
  compileRiskRule({
    id: 'deps',
    severity: 'elevated',
    paths: ['package.json', 'package-lock.json'],
    gates: { requiredChecks: ['ci/audit'] },
  }),
  compileRiskRule({
    id: 'migrations',
    severity: 'elevated',
    paths: ['db/migrations/**'],
    gates: { requiredChecks: ['ci/schema'], migrationProofChecks: ['ci/migrate-up-down'] },
  }),
  compileRiskRule({ id: 'docs', severity: 'low', paths: ['docs/**', '*.md'], gates: { requiredChecks: ['ci/docs'] } }),
  compileRiskRule({ id: 'wide', severity: 'elevated', min_changed_files: 3 }),
  compileRiskRule({
    id: 'deletions',
    severity: 'low',
    kinds: ['deleted'],
    gates: { requiredChecks: ['ci/deletions'] },
  }),
  compileRiskRule({ id: 'review-docs', severity: 'low', paths: ['docs/**'], gates: { securityReview: true } }),
  compileRiskRule({ id: 'human-docs', severity: 'low', paths: ['docs/legal/**'], gates: { human: true } }),
];
const policy = (rules = RULES, mode: 'advisory' | 'enforced' = 'advisory'): RiskPolicy => ({
  mode,
  revision: 'rev-1',
  rules,
});
const change = (path: string, kind: RiskChangeKind = 'modified', previousPath?: string): RiskChange => ({
  path,
  kind,
  ...(previousPath ? { previousPath } : {}),
});
const diff = (...changes: RiskChange[]): RiskDiff => ({
  status: 'complete',
  head: 'h'.repeat(40),
  mergeBase: 'b'.repeat(40),
  changes,
});
const NO_GATES = { requiredChecks: [], migrationProofChecks: [], securityReview: false, human: false };

test('a docs-only diff is low and adds only the gates of the docs rule', () => {
  const result = assessRisk(policy(), diff(change('README.md'), change('CHANGELOG.md')));
  assert.equal(result.severity, 'low');
  assert.deepEqual(result.matchedRuleIds, ['docs']);
  assert.deepEqual(result.gates, { ...NO_GATES, requiredChecks: ['ci/docs'] });
});

test('a complete diff that matches no rule is low with no extra gates', () => {
  const result = assessRisk(policy(), diff(change('src/util.ts')));
  assert.equal(result.severity, 'low');
  assert.deepEqual(result.matchedRuleIds, []);
  assert.deepEqual(result.gates, NO_GATES);
});

test('an empty complete diff is low', () => {
  assert.equal(assessRisk(policy(), diff()).severity, 'low');
});

test('an IAM or auth change is high and gets the human floor and a security review', () => {
  const result = assessRisk(policy(), diff(change('src/auth/token.ts')));
  assert.equal(result.severity, 'high');
  assert.deepEqual(result.matchedRuleIds, ['iam']);
  assert.deepEqual(result.gates, {
    requiredChecks: ['ci/security'],
    migrationProofChecks: [],
    securityReview: true,
    human: true,
  });
});

test('a sensitive CI or config change is elevated and gets the security review floor but no human', () => {
  for (const path of ['.forgejo/workflows/ci.yaml', 'deploy/app.yaml']) {
    const result = assessRisk(policy(), diff(change(path)));
    assert.equal(result.severity, 'elevated');
    assert.deepEqual(result.matchedRuleIds, ['ci-config']);
    assert.deepEqual(result.gates, {
      requiredChecks: ['ci/config-lint'],
      migrationProofChecks: [],
      securityReview: true,
      human: false,
    });
  }
});

test('dependency manifests and lockfiles are elevated', () => {
  for (const path of ['package.json', 'package-lock.json']) {
    const result = assessRisk(policy(), diff(change(path)));
    assert.equal(result.severity, 'elevated');
    assert.deepEqual(result.gates.requiredChecks, ['ci/audit']);
  }
});

test('a migration adds its named check and its migration proof check', () => {
  const result = assessRisk(policy(), diff(change('db/migrations/001_users.sql', 'added')));
  assert.equal(result.severity, 'elevated');
  assert.deepEqual(result.gates.requiredChecks, ['ci/schema']);
  assert.deepEqual(result.gates.migrationProofChecks, ['ci/migrate-up-down']);
});

test('a rename into a protected path matches on the new path', () => {
  const result = assessRisk(policy(), diff(change('src/auth/new.ts', 'renamed', 'src/lib/old.ts')));
  assert.equal(result.severity, 'high');
  assert.deepEqual(result.matchedRuleIds, ['iam']);
});

test('a rename out of a protected path still matches on the previous path', () => {
  const result = assessRisk(policy(), diff(change('src/lib/moved.ts', 'renamed', 'src/auth/token.ts')));
  assert.equal(result.severity, 'high');
  assert.deepEqual(result.matchedRuleIds, ['iam']);
  assert.equal(result.gates.human, true);
});

test('a rename away from a migration keeps its proof check', () => {
  const result = assessRisk(policy(), diff(change('archive/001.sql', 'renamed', 'db/migrations/001.sql')));
  assert.deepEqual(result.gates.migrationProofChecks, ['ci/migrate-up-down']);
});

test('a rename counts as one file entry for min_changed_files', () => {
  const rename = change('src/b.ts', 'renamed', 'src/a.ts');
  assert.equal(assessRisk(policy(), diff(rename, change('src/c.ts'))).severity, 'low');
  assert.equal(assessRisk(policy(), diff(rename, change('src/c.ts'), change('src/d.ts'))).severity, 'elevated');
});

test('min_changed_files is inclusive at the threshold', () => {
  const files = (n: number) => diff(...Array.from({ length: n }, (_, i) => change(`src/f${i}.ts`)));
  assert.deepEqual(assessRisk(policy(), files(2)).matchedRuleIds, []);
  assert.deepEqual(assessRisk(policy(), files(3)).matchedRuleIds, ['wide']);
  assert.deepEqual(assessRisk(policy(), files(4)).matchedRuleIds, ['wide']);
});

test('a rule with several selector groups needs all of them to match', () => {
  const both = [
    compileRiskRule({
      id: 'big-auth',
      severity: 'high',
      paths: ['src/auth/**'],
      kinds: ['deleted'],
      min_changed_files: 2,
    }),
  ];
  const ids = (d: RiskDiff) => assessRisk(policy(both), d).matchedRuleIds;
  assert.deepEqual(ids(diff(change('src/auth/a.ts', 'deleted'), change('x.ts'))), ['big-auth']);
  assert.deepEqual(ids(diff(change('src/auth/a.ts', 'modified'), change('x.ts'))), []);
  assert.deepEqual(ids(diff(change('src/other/a.ts', 'deleted'), change('x.ts'))), []);
  assert.deepEqual(ids(diff(change('src/auth/a.ts', 'deleted'))), []);
});

test('a kinds selector matches when any listed kind is present', () => {
  const rules = [compileRiskRule({ id: 'k', severity: 'elevated', kinds: ['deleted', 'renamed'] })];
  assert.deepEqual(assessRisk(policy(rules), diff(change('a', 'renamed', 'b'))).matchedRuleIds, ['k']);
  assert.deepEqual(assessRisk(policy(rules), diff(change('a', 'added'))).matchedRuleIds, []);
});

test('mixed rules with conflicting severities keep the greatest severity and union every gate', () => {
  const result = assessRisk(
    policy(),
    diff(
      change('docs/guide.md'),
      change('db/migrations/002.sql', 'added'),
      change('src/auth/session.ts'),
      change('old.ts', 'deleted'),
    ),
  );
  assert.equal(result.severity, 'high');
  assert.deepEqual(result.matchedRuleIds, ['deletions', 'docs', 'iam', 'migrations', 'review-docs', 'wide']);
  assert.deepEqual(result.gates.requiredChecks, ['ci/deletions', 'ci/docs', 'ci/schema', 'ci/security']);
  assert.deepEqual(result.gates.migrationProofChecks, ['ci/migrate-up-down']);
  assert.equal(result.gates.securityReview, true);
  assert.equal(result.gates.human, true);
});

test('a lower-severity match cannot erase the gates of a stricter match', () => {
  const result = assessRisk(
    policy(),
    diff(
      change('docs/legal/terms.md'),
      change('src/auth/a.ts'),
      change('db/migrations/3.sql', 'added'),
      change('package.json'),
    ),
  );
  assert.equal(result.severity, 'high');
  for (const name of ['ci/security', 'ci/schema', 'ci/audit', 'ci/docs'])
    assert.ok(result.gates.requiredChecks.includes(name), name);
  assert.deepEqual(result.gates.migrationProofChecks, ['ci/migrate-up-down']);
  assert.equal(result.gates.human, true);
});

test('an explicit gate on a low rule is kept next to a stricter severity', () => {
  const rules = [
    compileRiskRule({ id: 'low-human', severity: 'low', paths: ['docs/**'], gates: { human: true } }),
    compileRiskRule({ id: 'elev', severity: 'elevated', paths: ['package.json'] }),
  ];
  const result = assessRisk(policy(rules), diff(change('docs/a.md'), change('package.json')));
  assert.equal(result.severity, 'elevated');
  assert.equal(result.gates.human, true);
  assert.equal(result.gates.securityReview, true);
});

test('the result does not depend on the order of rules, changes or selectors', () => {
  const changes = [
    change('docs/legal/terms.md'),
    change('src/auth/a.ts'),
    change('db/migrations/3.sql', 'added'),
    change('package.json'),
    change('old.ts', 'deleted'),
    change('x.ts', 'renamed', 'infra/iam/y.ts'),
  ];
  const expected = assessRisk(policy(), diff(...changes));
  for (let shift = 0; shift < changes.length; shift++) {
    const rotated = [...changes.slice(shift), ...changes.slice(0, shift)];
    assert.deepEqual(assessRisk(policy(), diff(...rotated)), expected);
    assert.deepEqual(assessRisk(policy([...RULES].reverse()), diff(...[...rotated].reverse())), expected);
  }
  const swapped = RULES.map((rule) => ({
    ...rule,
    ...(rule.paths ? { paths: [...rule.paths].reverse() } : {}),
    ...(rule.kinds ? { kinds: [...rule.kinds].reverse() } : {}),
  }));
  assert.deepEqual(assessRisk(policy(swapped), diff(...changes)), expected);
});

test('matched rule ids and gate names are sorted and unique', () => {
  const rules = [
    compileRiskRule({ id: 'b', severity: 'low', paths: ['a/**'], gates: { requiredChecks: ['z', 'y'] } }),
    compileRiskRule({ id: 'a', severity: 'low', paths: ['a/**'], gates: { requiredChecks: ['y', 'x'] } }),
  ];
  const result = assessRisk(policy(rules), diff(change('a/1'), change('a/2')));
  assert.deepEqual(result.matchedRuleIds, ['a', 'b']);
  assert.deepEqual(result.gates.requiredChecks, ['x', 'y', 'z']);
});

test('an unknown diff is severity unknown with the human gate and is never low', () => {
  const result = assessRisk(policy(), { status: 'unknown', reason: 'diff-too-large' });
  assert.equal(result.severity, 'unknown');
  assert.equal(result.gates.human, true);
  assert.equal(result.diff, null);
  assert.deepEqual(result.matchedRuleIds, []);
  const noRules = assessRisk(policy([]), { status: 'unknown', reason: 'forge-error' });
  assert.equal(noRules.severity, 'unknown');
  assert.equal(noRules.gates.human, true);
});

test('the assessment carries the policy revision and the diff identity, in both modes', () => {
  const advisory = assessRisk(policy(), diff(change('docs/a.md')));
  assert.equal(advisory.policyRevision, 'rev-1');
  assert.deepEqual(advisory.diff, { head: 'h'.repeat(40), mergeBase: 'b'.repeat(40) });
  assert.deepEqual(assessRisk(policy(RULES, 'enforced'), diff(change('docs/a.md'))), advisory);
});

test('a global-flag path pattern gives the same answer on every call', () => {
  const rules = [{ id: 'g', severity: 'high' as const, paths: [/^secret\.txt$/g] }];
  const d = diff(change('a', 'renamed', 'secret.txt'));
  assert.deepEqual(assessRisk(policy(rules), d).matchedRuleIds, ['g']);
  assert.deepEqual(assessRisk(policy(rules), d).matchedRuleIds, ['g']);
});

test('a rule without a selector, with an empty selector or with a bad severity is refused', () => {
  assert.throws(() => compileRiskRule({ id: 'none', severity: 'high' }), /at least one selector/);
  assert.throws(() => compileRiskRule({ id: 'empty', severity: 'high', paths: [] }), /non-empty/);
  assert.throws(() => compileRiskRule({ id: 'zero', severity: 'high', min_changed_files: 0 }), /positive integer/);
  assert.throws(() => compileRiskRule({ id: 'sev', severity: 'critical' as 'high', paths: ['a'] }), /severity/);
  assert.throws(
    () => assessRisk(policy([{ id: 'raw', severity: 'high' }]), diff(change('a'))),
    /at least one selector/,
  );
});
