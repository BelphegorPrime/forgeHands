// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// Parsing the optional `risk` object of a MERGE_POLICY entry: legacy entries stay risk-free, bad input fails at startup with a MERGE_POLICY message.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { parseRiskPolicy } from '../src/agent/risk-config.ts';
import { env, withMerge } from './helpers/direct.ts';

const legacy = { deny: ['compose.yaml'], reasons: [null], twoKeys: [] };
const policyWith = (risk, extra = {}) => ({ 'owner/hello': { deny: ['compose.yaml'], ...extra, risk } });
const load = (risk, extra = {}) =>
  loadConfig(env(withMerge({ MERGE_POLICY: JSON.stringify(policyWith(risk, extra)) })));
const fullRule = {
  id: 'migrations',
  severity: 'elevated',
  paths: ['db/migrations/**'],
  kinds: ['added'],
  min_changed_files: 1,
  required_checks: ['ci/schema'],
  migration_proof_checks: ['ci/migrate-up-down'],
  security_review: true,
  human: false,
};

test('MERGE_POLICY risk: a legacy entry has no risk property at all', () => {
  const rule = loadConfig(env(withMerge())).mergePolicy.get('owner/hello');
  assert.equal('risk' in rule, false);
});

test('MERGE_POLICY risk: an empty rules list defaults to advisory with no trusted publishers', () => {
  const risk = load({ rules: [] }).mergePolicy.get('owner/hello').risk;
  assert.equal(risk.mode, 'advisory');
  assert.deepEqual(risk.trustedCheckPublishers, []);
  assert.deepEqual(risk.rules, []);
});

test('MERGE_POLICY risk: a full valid rule round-trips with compiled path regexes', () => {
  const risk = load({ rules: [fullRule], trusted_check_publishers: ['Bot-CI', 'bot-ci', 'Alpha'] }).mergePolicy.get(
    'owner/hello',
  ).risk;
  assert.equal(risk.rules.length, 1);
  const [rule] = risk.rules;
  assert.equal(rule.id, 'migrations');
  assert.equal(rule.severity, 'elevated');
  assert.ok(rule.paths[0].test('db/migrations/1.sql'));
  assert.deepEqual(rule.kinds, ['added']);
  assert.equal(rule.min_changed_files, 1);
  assert.deepEqual(rule.gates, {
    requiredChecks: ['ci/schema'],
    migrationProofChecks: ['ci/migrate-up-down'],
    securityReview: true,
    human: false,
  });
  assert.deepEqual(risk.trustedCheckPublishers, ['alpha', 'bot-ci']);
});

test('MERGE_POLICY risk: enforced parses when the parser is called directly', () => {
  const risk = parseRiskPolicy('owner/hello', { mode: 'enforced', rules: [] }, legacy);
  assert.equal(risk.mode, 'enforced');
});

test('MERGE_POLICY risk: every invalid shape is rejected with a MERGE_POLICY message', () => {
  const bad = (risk) => () => parseRiskPolicy('owner/hello', risk, legacy);
  assert.throws(bad({ rules: [], bogus: 1 }), /MERGE_POLICY/);
  assert.throws(bad({ rules: [{ id: 'a', severity: 'low', paths: ['x'], bogus: 1 }] }), /MERGE_POLICY/);
  assert.throws(
    bad({
      rules: [
        { id: 'a', severity: 'low', paths: ['x'] },
        { id: 'a', severity: 'low', paths: ['y'] },
      ],
    }),
    /MERGE_POLICY/,
  );
  assert.throws(bad({ rules: [{ id: 'a\nb', severity: 'low', paths: ['x'] }] }), /MERGE_POLICY/);
  assert.throws(
    bad({ rules: [{ id: 'a', severity: 'low', paths: ['x'], required_checks: ['ci/\tx'] }] }),
    /MERGE_POLICY/,
  );
  assert.throws(bad({ rules: [{ id: 'a', severity: 'low', paths: [] }] }), /MERGE_POLICY/);
  assert.throws(bad({ rules: [{ id: 'a', severity: 'low', paths: [''] }] }), /MERGE_POLICY/);
  assert.throws(bad({ rules: [{ id: 'a', severity: 'low', min_changed_files: 0 }] }), /MERGE_POLICY/);
  assert.throws(bad({ rules: [{ id: 'a', severity: 'low', min_changed_files: 1.5 }] }), /MERGE_POLICY/);
  assert.throws(
    bad({ rules: [{ id: 'a', severity: 'low', min_changed_files: Number.MAX_SAFE_INTEGER + 1 }] }),
    /MERGE_POLICY/,
  );
  assert.throws(bad({ mode: 'strict', rules: [] }), /MERGE_POLICY/);
  assert.throws(bad({ rules: [{ id: 'a', severity: 'critical', paths: ['x'] }] }), /MERGE_POLICY/);
  assert.throws(bad({ rules: [{ id: 'a', severity: 'low', paths: ['x'], human: 'yes' }] }), /MERGE_POLICY/);
  assert.throws(bad({ rules: [{ id: 'a', severity: 'low', paths: ['x'], required_checks: ['   '] }] }), /MERGE_POLICY/);
});

test('MERGE_POLICY risk: a check name with surrounding spaces stays exactly as written', () => {
  const risk = parseRiskPolicy(
    'owner/hello',
    { rules: [{ id: 'a', severity: 'low', paths: ['x'], required_checks: [' ci/schema '] }] },
    legacy,
  );
  assert.deepEqual(risk.rules[0].gates.requiredChecks, [' ci/schema ']);
});

test('MERGE_POLICY risk: revision is hex, order-insensitive and duplicate-insensitive, but changes with any semantic change', () => {
  const base = {
    mode: 'advisory',
    rules: [
      fullRule,
      { id: 'docs', severity: 'low', paths: ['docs/**', 'docs/**'], required_checks: ['ci/docs', 'ci/docs'] },
    ],
    trusted_check_publishers: ['Bot-CI'],
  };
  const reordered = {
    rules: [
      { required_checks: ['ci/docs'], paths: ['docs/**'], severity: 'low', id: 'docs' },
      { ...fullRule, paths: ['db/migrations/**', 'db/migrations/**'], kinds: ['added', 'added'] },
    ],
    trusted_check_publishers: ['bot-ci', 'BOT-CI'],
    mode: 'advisory',
  };
  const a = parseRiskPolicy('owner/hello', base, legacy);
  const b = parseRiskPolicy('owner/hello', reordered, legacy);
  assert.match(a.revision, /^[0-9a-f]{64}$/);
  assert.equal(a.revision, b.revision);
  const changedPath = parseRiskPolicy(
    'owner/hello',
    { ...base, rules: [{ ...fullRule, paths: ['db/other/**'] }, base.rules[1]] },
    legacy,
  );
  assert.notEqual(changedPath.revision, a.revision);
  const changedCheck = parseRiskPolicy(
    'owner/hello',
    { ...base, rules: [{ ...fullRule, required_checks: ['ci/other'] }, base.rules[1]] },
    legacy,
  );
  assert.notEqual(changedCheck.revision, a.revision);
  const changedMode = parseRiskPolicy('owner/hello', { ...base, mode: 'enforced' }, legacy);
  assert.notEqual(changedMode.revision, a.revision);
  const changedDeny = parseRiskPolicy('owner/hello', base, { deny: ['other.yaml'], reasons: [null], twoKeys: [] });
  assert.notEqual(changedDeny.revision, a.revision);
  const changedReason = parseRiskPolicy('owner/hello', base, {
    deny: ['compose.yaml'],
    reasons: ['needs a human'],
    twoKeys: [],
  });
  assert.notEqual(changedReason.revision, a.revision);
});
