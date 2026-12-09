import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WRITABLE_DECISION_KINDS, DECISION_STATUSES, decisionContinuationKey, parseDecisionRequest } from '../src/types/decision.ts';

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
    options: [{ id: 'retry', label: 'Retry', consequence: 'Runs again' }, { id: 'hold', label: 'Hold', consequence: 'Waits for a human' }],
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
  assert.deepEqual(
    DECISION_STATUSES,
    ['pending', 'resolved', 'rejected', 'deferred', 'expired', 'stale'],
  );
  assert.strictEqual(decisionContinuationKey('d1'), 'decision:d1');
});

test('parseDecisionRequest accepts a valid request and returns an equal copy', () => {
  assert.deepEqual(parseDecisionRequest(validRequest()), validRequest());
});
