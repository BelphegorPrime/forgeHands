import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRiskEvidenceLines, type RiskTuple, riskEvidenceLine } from '../src/agent/risk-review-line.ts';

const HEAD_40 = 'a'.repeat(40);
const HEAD_64 = 'b'.repeat(64);
const MERGE_BASE = 'c'.repeat(40);
const REVISION = 'd'.repeat(64);
const tuple: RiskTuple = { head: HEAD_40, mergeBase: MERGE_BASE, policyRevision: REVISION };

function line(overrides: Partial<Record<'head' | 'mergeBase' | 'policyRevision', string | null>> = {}): string {
  const t = { ...tuple, ...overrides } as RiskTuple;
  return riskEvidenceLine(t);
}

test('the builder and parser round trip the canonical line', () => {
  const text = riskEvidenceLine(tuple);
  assert.equal(text, `ForgeHands-Risk-Review: head=${HEAD_40} merge_base=${MERGE_BASE} policy_revision=${REVISION}`);
  assert.deepEqual(parseRiskEvidenceLines(text), [tuple]);
});

test('a null merge base prints none and parses back to null', () => {
  const text = riskEvidenceLine({ ...tuple, mergeBase: null });
  assert.equal(text, `ForgeHands-Risk-Review: head=${HEAD_40} merge_base=none policy_revision=${REVISION}`);
  assert.deepEqual(parseRiskEvidenceLines(text), [{ ...tuple, mergeBase: null }]);
});

test('a full 64-character head is accepted', () => {
  const text = riskEvidenceLine({ ...tuple, head: HEAD_64, mergeBase: HEAD_64 });
  assert.deepEqual(parseRiskEvidenceLines(text), [{ ...tuple, head: HEAD_64, mergeBase: HEAD_64 }]);
});

test('a short, prefix or non-hex head is rejected', () => {
  for (const head of ['a'.repeat(12), 'a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'A'.repeat(40), 'g'.repeat(40)]) {
    assert.deepEqual(parseRiskEvidenceLines(line({ head })), [], head);
  }
});

test('a short or non-hex merge base is rejected', () => {
  for (const mergeBase of ['c'.repeat(12), 'c'.repeat(39), 'c'.repeat(41), 'nonee', 'NONE']) {
    assert.deepEqual(parseRiskEvidenceLines(line({ mergeBase })), [], mergeBase);
  }
});

test('a missing key is rejected', () => {
  const text = `ForgeHands-Risk-Review: head=${HEAD_40} policy_revision=${REVISION}`;
  assert.deepEqual(parseRiskEvidenceLines(text), []);
});

test('an uppercase key is rejected', () => {
  const text = `ForgeHands-Risk-Review: HEAD=${HEAD_40} merge_base=${MERGE_BASE} policy_revision=${REVISION}`;
  assert.deepEqual(parseRiskEvidenceLines(text), []);
});

test('a wrong key order is rejected', () => {
  const text = `ForgeHands-Risk-Review: merge_base=${MERGE_BASE} head=${HEAD_40} policy_revision=${REVISION}`;
  assert.deepEqual(parseRiskEvidenceLines(text), []);
});

test('an extra key is rejected', () => {
  const text = `ForgeHands-Risk-Review: head=${HEAD_40} merge_base=${MERGE_BASE} policy_revision=${REVISION} extra=x`;
  assert.deepEqual(parseRiskEvidenceLines(text), []);
});

test('a duplicate key is rejected', () => {
  const text = `ForgeHands-Risk-Review: head=${HEAD_40} head=${HEAD_40} merge_base=${MERGE_BASE} policy_revision=${REVISION}`;
  assert.deepEqual(parseRiskEvidenceLines(text), []);
});

test('a non-hex policy revision is rejected', () => {
  for (const policyRevision of ['rev-1', 'v1', 'A'.repeat(64), 'e'.repeat(65)]) {
    assert.deepEqual(parseRiskEvidenceLines(line({ policyRevision })), [], policyRevision);
  }
});

test('prose containing the line mid-sentence is rejected', () => {
  const text = `Evidence follows: ForgeHands-Risk-Review: head=${HEAD_40} merge_base=${MERGE_BASE} policy_revision=${REVISION}`;
  assert.deepEqual(parseRiskEvidenceLines(text), []);
});

test('trailing text on the line is rejected', () => {
  const text = `${line()} and then some more`;
  assert.deepEqual(parseRiskEvidenceLines(text), []);
});

test('two lines return two tuples in order', () => {
  const second: RiskTuple = { head: HEAD_64, mergeBase: null, policyRevision: 'e'.repeat(40) };
  const text = `${riskEvidenceLine(tuple)}\n${riskEvidenceLine(second)}`;
  assert.deepEqual(parseRiskEvidenceLines(text), [tuple, second]);
});

test('lines that are not exactly the evidence line are skipped', () => {
  const text = ['intro', riskEvidenceLine(tuple), '', `trailing ${riskEvidenceLine(tuple)}`, 'end'].join('\n');
  assert.deepEqual(parseRiskEvidenceLines(text), [tuple]);
});
