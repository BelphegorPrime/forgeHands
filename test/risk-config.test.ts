// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// Parsing the optional `risk` object of a MERGE_POLICY entry: legacy entries stay risk-free, bad input fails at startup with a MERGE_POLICY message.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { parseRiskPolicy } from '../src/agent/risk-config.ts';
import { env, sensitiveRoutes, withMerge } from './helpers/direct.ts';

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

const loadStartupRisk = (risk, variables = {}) =>
  loadConfig(env(withMerge({ ...variables, MERGE_POLICY: JSON.stringify(policyWith(risk)) })));
const lowRule = { id: 'docs', severity: 'low', paths: ['docs/**'] };
const enforced = (rule, extra = {}) => ({ mode: 'enforced', rules: [rule], ...extra });
const reviewPrerequisite = 'MERGE_POLICY: risk of owner/hello can request a security review and needs ';
const publishersPrerequisite =
  'MERGE_POLICY: risk of owner/hello names checks and needs trusted_check_publishers: the dedicated CI account logins whose check statuses count (never the pull request worker)';
const reviewer = { SECURITY_REVIEWERS: 'security-test-bot' };
const dedicatedSensitive = () => {
  const routes = JSON.parse(sensitiveRoutes());
  routes['sensitive:review'].forgejo_token_secret = 'SECURITY_TOKEN';
  return routes;
};
const fakeToken = { AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL,SECURITY_TOKEN', SECURITY_TOKEN: 'test-security-token' };

test('risk startup: advisory high and legacy load without independent reviewers or trusted publishers', () => {
  const loaded = loadStartupRisk({
    mode: 'advisory',
    rules: [{ ...fullRule, severity: 'high', required_checks: [' ci/schema '] }],
  });
  const risk = loaded.mergePolicy.get('owner/hello').risk;
  assert.equal(loaded.securityReviewers, null);
  assert.deepEqual(risk.trustedCheckPublishers, []);
  assert.deepEqual(risk.rules[0].gates.requiredChecks, [' ci/schema ']);
  assert.equal(loadConfig(env(withMerge())).mergePolicy.get('owner/hello').risk, undefined);
});

test('risk startup: enforced review prerequisites precede publisher and activation checks', () => {
  const risk = enforced(fullRule);
  const routes = JSON.parse(sensitiveRoutes());
  assert.throws(() => loadStartupRisk(risk), { message: reviewPrerequisite + 'SECURITY_REVIEWERS' });
  assert.throws(() => loadStartupRisk(risk, reviewer), { message: reviewPrerequisite + 'a sensitive_review route' });
  const credentialError =
    reviewPrerequisite +
    '"forgejo_token_secret" on every sensitive_review route, so that the worker cannot sign as the security reviewer';
  assert.throws(() => loadStartupRisk(risk, { ...reviewer, LABEL_ROUTES: sensitiveRoutes() }), {
    message: credentialError,
  });
  const mixed = { ...dedicatedSensitive(), 'sensitive:other': routes['sensitive:review'] };
  assert.throws(() => loadStartupRisk(risk, { ...reviewer, ...fakeToken, LABEL_ROUTES: JSON.stringify(mixed) }), {
    message: credentialError,
  });
  assert.throws(
    () => loadStartupRisk(risk, { ...reviewer, ...fakeToken, LABEL_ROUTES: JSON.stringify(dedicatedSensitive()) }),
    { message: publishersPrerequisite },
  );
});

test('risk startup: explicitly requested security review on enforced low risk still needs reviewers', () => {
  assert.throws(() => loadStartupRisk(enforced({ ...lowRule, security_review: true })), {
    message: reviewPrerequisite + 'SECURITY_REVIEWERS',
  });
});

for (const field of ['required_checks', 'migration_proof_checks']) {
  test('risk startup: enforced ' + field + ' needs a nonempty trusted publisher list', () => {
    assert.throws(
      () => loadStartupRisk(enforced({ ...lowRule, [field]: ['ci/check'] }, { trusted_check_publishers: [] })),
      { message: publishersPrerequisite },
    );
  });
}

test('risk startup: enforced starts with no gates, and with every prerequisite of its gates satisfied', () => {
  const plain = loadStartupRisk(enforced(lowRule));
  assert.equal(plain.mergePolicy.get('owner/hello').risk.mode, 'enforced');
  const complete = loadStartupRisk(
    enforced({ ...fullRule, severity: 'high' }, { trusted_check_publishers: ['ci-test-bot'] }),
    {
      ...reviewer,
      ...fakeToken,
      LABEL_ROUTES: JSON.stringify(dedicatedSensitive()),
    },
  );
  const risk = complete.mergePolicy.get('owner/hello').risk;
  assert.equal(risk.mode, 'enforced');
  assert.deepEqual(risk.trustedCheckPublishers, ['ci-test-bot']);
});

test('MERGE_POLICY risk: revision ignores false gates and repeated deny entries, but follows deny precedence', () => {
  const rule = { id: 'r', severity: 'low', paths: ['docs/**'] };
  const plain = parseRiskPolicy('owner/hello', { rules: [rule] }, legacy);
  const falseGates = parseRiskPolicy(
    'owner/hello',
    { rules: [{ ...rule, security_review: false, human: false }] },
    legacy,
  );
  assert.equal(falseGates.revision, plain.revision);
  const withGate = parseRiskPolicy('owner/hello', { rules: [{ ...rule, human: true }] }, legacy);
  assert.notEqual(withGate.revision, plain.revision);

  const once = { deny: ['infra/**', 'infra/prod/**'], reasons: ['general', 'production'], twoKeys: [] };
  const repeated = {
    deny: ['infra/**', 'infra/prod/**', 'infra/**'],
    reasons: ['general', 'production', 'general'],
    twoKeys: [],
  };
  assert.equal(
    parseRiskPolicy('owner/hello', { rules: [rule] }, repeated).revision,
    parseRiskPolicy('owner/hello', { rules: [rule] }, once).revision,
  );
  const reversed = { deny: ['infra/prod/**', 'infra/**'], reasons: ['production', 'general'], twoKeys: [] };
  assert.notEqual(
    parseRiskPolicy('owner/hello', { rules: [rule] }, reversed).revision,
    parseRiskPolicy('owner/hello', { rules: [rule] }, once).revision,
  );
});
