// @ts-nocheck
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sanitizeAttempt } from '../src/store/attempts.ts';

const record = () => ({
  schemaVersion: 1,
  jobKey: 'job:1',
  conversationId: 'conv-1',
  repository: 'marcel/forgeHands',
  issue: 240,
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
  costAmount: null,
  costCurrency: null,
  reviewVerdict: 'approved',
});

test('valid record round-trips into a clean allowlisted copy', () => {
  const value = record();
  const clean = sanitizeAttempt({ ...value, prompt: 'secret', events: [], token: 'secret', email: 'person' });
  assert.deepEqual(clean, value);
});
test('accepts a canonical revert job key without accepting bangs in other positions or fields', () => {
  const value = {
    ...record(),
    jobKey: 'marcel/forgehands!pr274:main:red:61f61cb8',
    route: 'main:red',
    workflowKind: 'main_red',
  };
  assert.deepEqual(sanitizeAttempt(value), value);
  for (const jobKey of [
    'marcel/forgehands!not-a-pr:main:red:61f61cb8',
    'marcel/forgehands!pr0:main:red:61f61cb8',
    'marcel/forgehands!pr274:main!red:61f61cb8',
    'marcel/forgehands!pr274:main:red:invalid!',
    'a'.repeat(117) + '!pr1:main:red:61f61cb8',
  ]) {
    assert.equal(sanitizeAttempt({ ...value, jobKey }), null, jobKey);
  }
  assert.equal(sanitizeAttempt({ ...value, route: 'main!red' }), null);
});
test('rejects invalid schema, required fields, identifiers, numbers and verdicts', () => {
  const invalid = [
    { schemaVersion: 2 },
    { jobKey: '' },
    { conversationId: 'bad!id' },
    { repository: 'x'.repeat(129) },
    { route: 'bad*' },
    { profile: '' },
    { tier: 3 },
    { workflowKind: '' },
    { workflowStage: '' },
    { issue: -1 },
    { pullRequest: 1.1 },
    { round: Infinity },
    { retry: Number.MAX_SAFE_INTEGER + 1 },
    { queuedAt: -1 },
    { startedAt: NaN },
    { finishedAt: -1 },
    { finishedAt: 0 },
    { terminalReason: 'bad!' },
    { infrastructureKind: 'x'.repeat(129) },
    { requestedModel: 'x'.repeat(129) },
    { actualModel: 3 },
    { actualProvider: 'bad!' },
    { costAmount: Infinity },
    { costCurrency: 'bad!' },
    { reviewVerdict: 'unknown' },
    { tokens: { prompt: -1, completion: 0, cache_read: 0, cache_write: 0, reasoning: 0 } },
    { tokens: { prompt: 0, completion: 0, cache_read: 0, cache_write: 0 } },
    { tokens: [] },
  ];
  for (const patch of invalid) assert.equal(sanitizeAttempt({ ...record(), ...patch }), null, JSON.stringify(patch));
  assert.equal(sanitizeAttempt(null), null);
});
test('rejects a 129-character model name', () => {
  assert.equal(sanitizeAttempt({ ...record(), requestedModel: 'm'.repeat(129) }), null);
});
