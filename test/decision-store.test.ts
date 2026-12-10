import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WRITABLE_DECISION_KINDS,
  DECISION_STATUSES,
  decisionContinuationKey,
  parseDecisionRequest,
} from '../src/types/decision.ts';

function validRequest() {
  return {
    id: 'd1',
    kind: 'retry_handback',
    repository: 'marcel/forgeHands',
    issue: 7,
    branch: 'ai/issue-7',
    head: 'a'.repeat(40),
    evidence: [{ type: 'job', id: 'j1', sha: 'a'.repeat(40) }],
    scope: 'handback',
    options: [
      { id: 'retry', label: 'Retry', consequence: 'Runs again' },
      { id: 'hold', label: 'Hold', consequence: 'Waits for a human' },
    ],
    recommended: 'retry',
    risk: 'low',
    policyVersion: 'p1',
    reason: 'r',
    provenance: 'test',
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-02T00:00:00.000Z',
  };
}

test('decision kinds: only retry_handback is writable', () => {
  assert.deepEqual(WRITABLE_DECISION_KINDS, ['retry_handback']);
});

test('decision statuses and continuation key', () => {
  assert.deepEqual(DECISION_STATUSES, ['pending', 'resolved', 'rejected', 'deferred', 'expired', 'stale']);
  assert.strictEqual(decisionContinuationKey('d1'), 'decision:d1');
});

test('parseDecisionRequest accepts a valid request and returns an equal copy', () => {
  assert.deepEqual(parseDecisionRequest(validRequest()), validRequest());
});

test('parseDecisionRequest rejects a wrong kind', () => {
  const r: any = validRequest();
  r.kind = 'nope';
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects an empty id', () => {
  const r: any = validRequest();
  r.id = '';
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects a bad repository', () => {
  const r: any = validRequest();
  r.repository = 'nope';
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects a non-integer issue', () => {
  const r: any = validRequest();
  r.issue = 1.5;
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects a head that is too short', () => {
  const r: any = validRequest();
  r.head = 'a'.repeat(39);
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects an uppercase head', () => {
  const r: any = validRequest();
  r.head = 'A'.repeat(40);
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects no options', () => {
  const r: any = validRequest();
  r.options = [];
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects 11 options', () => {
  const r: any = validRequest();
  r.options = Array.from({ length: 11 }, (_, i) => ({ id: 'o' + i, label: 'L', consequence: 'C' }));
  r.recommended = 'o0';
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects duplicate option ids', () => {
  const r: any = validRequest();
  r.options = [{ id: 'retry', label: 'A', consequence: 'x' }, { id: 'retry', label: 'B', consequence: 'y' }];
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects a recommended id not in options', () => {
  const r: any = validRequest();
  r.recommended = 'missing';
  assert.strictEqual(parseDecisionRequest(r), null);
});
test('parseDecisionRequest rejects risk critical', () => {
  const r: any = validRequest();
  r.risk = 'critical';
  assert.strictEqual(parseDecisionRequest(r), null);
});
test('parseDecisionRequest rejects confidence 1.5', () => {
  const r: any = validRequest();
  r.confidence = 1.5;
  assert.strictEqual(parseDecisionRequest(r), null);
});

test('parseDecisionRequest rejects a timestamp without Z', () => {
  assert.equal(parseDecisionRequest({ ...validRequest(), createdAt: '2026-01-01T00:00:00+00:00' }), null);
});

test('parseDecisionRequest rejects a timestamp that is not canonical', () => {
  assert.equal(parseDecisionRequest({ ...validRequest(), createdAt: '2026-01-01' }), null);
});

test('parseDecisionRequest rejects expiresAt equal to createdAt', () => {
  const input = validRequest();
  assert.equal(parseDecisionRequest({ ...input, expiresAt: input.createdAt }), null);
});

test('parseDecisionRequest rejects non-object input', () => {
  for (const input of [null, [], 'x']) {
    assert.equal(parseDecisionRequest(input), null);
  }
});

test('parseDecisionRequest drops unknown keys', () => {
  const input = validRequest();
  const options = input.options.map((option, index) => (index === 0 ? { ...option, extra: 1 } : option));
  assert.deepEqual(parseDecisionRequest({ ...input, extra: 1, options }), validRequest());
});

test('parseDecisionRequest does not mutate the input', () => {
  const input = validRequest();
  const before = structuredClone(input);
  assert.ok(parseDecisionRequest(input));
  assert.deepEqual(input, before);
});

test('parseDecisionRequest output shares no nested references with the input', () => {
  const input = validRequest();
  const out = parseDecisionRequest(input);
  assert.ok(out);
  assert.notStrictEqual(out.options, input.options);
  assert.notStrictEqual(out.options[0], input.options[0]);
  assert.notStrictEqual(out.evidence, input.evidence);
  assert.notStrictEqual(out.evidence[0], input.evidence[0]);
});
