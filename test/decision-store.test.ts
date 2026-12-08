import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WRITABLE_DECISION_KINDS, DECISION_STATUSES, decisionContinuationKey } from '../src/types/decision.ts';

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
