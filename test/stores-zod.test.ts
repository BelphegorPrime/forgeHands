import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeAttempt } from '../src/store/attempts.ts';
import { decodeRiskRecord } from '../src/store/risk-records.ts';

const SECRET = 'SECRET-INPUT-VALUE!';
const SHA = 'a'.repeat(40);

const attempt = () => ({
  schemaVersion: 1,
  jobKey: 'job:1',
  conversationId: 'conv-1',
  repository: 'owner/repo',
  issue: 1,
  pullRequest: null,
  route: 'worker',
  profile: 'default',
  tier: 'standard',
  workflowKind: 'issue',
  workflowStage: 'worker',
  round: 0,
  retry: 0,
  queuedAt: null,
  startedAt: 1,
  finishedAt: 2,
  terminalReason: null,
  infrastructureKind: null,
  requestedModel: null,
  actualModel: null,
  actualProvider: null,
  tokens: { prompt: 1, completion: 2, cache_read: 0, cache_write: 0, reasoning: 0 },
  costAmount: 0.5,
  costCurrency: 'USD',
  reviewVerdict: 'approved',
});

const risk = () => ({
  repository: 'owner/repo',
  pullRequest: 2,
  head: SHA,
  mergeBase: null,
  assessedAt: 100,
  policyRevision: 'v1',
  mode: 'advisory',
  severity: 'low',
  matchedRuleIds: ['rule-1'],
  gates: { requiredChecks: ['build', 'build'], migrationProofChecks: [], securityReview: false, human: true },
  missingEvidence: ['no-tests'],
});

test('a valid attempt record is accepted with the same value and its unknown keys are dropped', () => {
  const input = attempt();
  assert.deepEqual(decodeAttempt(input), { ok: true, value: input });
  assert.deepEqual(decodeAttempt({ ...input, prompt: SECRET }), { ok: true, value: input });
});

test('a valid risk record is accepted with the same value and duplicate gate entries are dropped in first-seen order', () => {
  const input = risk();
  assert.deepEqual(decodeRiskRecord(input), {
    ok: true,
    value: { ...input, gates: { ...input.gates, requiredChecks: ['build'] } },
  });
});

test('an invalid nested attempt field is reported under its full path with the code of its kind', () => {
  const cases: [string, Record<string, unknown>, unknown][] = [
    [
      'a token count below zero',
      { tokens: { ...attempt().tokens, prompt: -1 } },
      { code: 'invalid_format', path: ['tokens', 'prompt'] },
    ],
    ['a token object that is missing', { tokens: undefined }, { code: 'invalid_type', path: ['tokens'] }],
    ['a token list that is an array', { tokens: [] }, { code: 'invalid_type', path: ['tokens'] }],
    ['a schema version other than 1', { schemaVersion: 2 }, { code: 'unexpected_value', path: ['schemaVersion'] }],
    ['an unknown review verdict', { reviewVerdict: 'maybe' }, { code: 'unexpected_value', path: ['reviewVerdict'] }],
    ['a finish time before the start', { finishedAt: 0 }, { code: 'unexpected_value', path: ['finishedAt'] }],
    ['an empty repository', { repository: '' }, { code: 'invalid_format', path: ['repository'] }],
  ];
  for (const [label, patch, issue] of cases) {
    assert.deepEqual(decodeAttempt({ ...attempt(), ...patch }), { ok: false, issues: [issue] }, label);
  }
});

test('every invalid field of an attempt is reported together, a finish before the start included', () => {
  const decoded = decodeAttempt({ ...attempt(), finishedAt: 0, costAmount: -1, round: -1 });
  assert.equal(decoded.ok, false);
  const byPath = (a: { path: readonly (string | number)[] }, b: { path: readonly (string | number)[] }) =>
    a.path.join().localeCompare(b.path.join());
  assert.deepEqual(
    [...decoded.issues].sort(byPath),
    [
      { code: 'invalid_format', path: ['costAmount'] },
      { code: 'unexpected_value', path: ['finishedAt'] },
      { code: 'invalid_format', path: ['round'] },
    ].sort(byPath),
  );
});

test('an invalid nested risk field is reported under its full path with the code of its kind', () => {
  const cases: [string, Record<string, unknown>, unknown][] = [
    [
      'a non-boolean human gate',
      { gates: { ...risk().gates, human: 'yes' } },
      { code: 'invalid_type', path: ['gates', 'human'] },
    ],
    [
      'a non-boolean security review gate',
      { gates: { ...risk().gates, securityReview: 1 } },
      { code: 'invalid_type', path: ['gates', 'securityReview'] },
    ],
    [
      'a malformed required check',
      { gates: { ...risk().gates, requiredChecks: ['build', true] } },
      { code: 'invalid_format', path: ['gates', 'requiredChecks', 1] },
    ],
    ['a gates value that is an array', { gates: [] }, { code: 'invalid_type', path: ['gates'] }],
    [
      'a gates value that is a class instance',
      { gates: new (class Gates {})() },
      { code: 'invalid_type', path: ['gates'] },
    ],
    [
      'a matched rule list that is not an array',
      { matchedRuleIds: 'rule-1' },
      { code: 'invalid_type', path: ['matchedRuleIds'] },
    ],
    [
      'a missing evidence list over the limit',
      { missingEvidence: Array.from({ length: 51 }, (_, i) => `e${i}`) },
      { code: 'invalid_format', path: ['missingEvidence'] },
    ],
    ['a head that is not a commit hash', { head: 'not-a-sha' }, { code: 'invalid_format', path: ['head'] }],
    ['a severity outside the set', { severity: 'critical' }, { code: 'unexpected_value', path: ['severity'] }],
  ];
  for (const [label, patch, issue] of cases) {
    assert.deepEqual(decodeRiskRecord({ ...risk(), ...patch }), { ok: false, issues: [issue] }, label);
  }
});

test('a record that is not an object is rejected at the root path', () => {
  for (const value of [null, [], 'string', 7]) {
    assert.deepEqual(decodeAttempt(value), { ok: false, issues: [{ code: 'invalid_type', path: [] }] });
    assert.deepEqual(decodeRiskRecord(value), { ok: false, issues: [{ code: 'invalid_type', path: [] }] });
  }
});

test('no rejected input value appears in an attempt or risk issue', () => {
  const attemptBad = [
    { tokens: { ...attempt().tokens, reasoning: SECRET } },
    { repository: SECRET },
    { reviewVerdict: SECRET },
    { costAmount: SECRET },
    { schemaVersion: SECRET },
  ];
  for (const patch of attemptBad) {
    const result = decodeAttempt({ ...attempt(), ...patch });
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(SECRET), JSON.stringify(patch));
  }
  const riskBad = [
    { gates: { ...risk().gates, requiredChecks: [SECRET] } },
    { gates: { ...risk().gates, human: SECRET } },
    { repository: SECRET },
    { mode: SECRET },
    { matchedRuleIds: [SECRET, SECRET] },
  ];
  for (const patch of riskBad) {
    const result = decodeRiskRecord({ ...risk(), ...patch });
    assert.equal(result.ok, false);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(SECRET), JSON.stringify(patch));
  }
});
