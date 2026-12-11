import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeAttempt, sanitizeAttempt } from '../src/store/attempts.ts';
import { decodeRiskRecord, sanitizeRiskRecord } from '../src/store/risk-records.ts';
import { decodeDecisionRecord, decodeDecisionRequest, parseDecisionRecord } from '../src/types/decision.ts';

test('attempt decoder reports a field path without echoing rejected data', () => {
  const input = {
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
    tokens: { prompt: 1, completion: 2, cache_read: 0, cache_write: 0, reasoning: 'private value' },
    costAmount: null,
    costCurrency: null,
    reviewVerdict: 'approved',
  };
  assert.deepEqual(decodeAttempt(input), {
    ok: false,
    issues: [{ code: 'invalid_format', path: ['tokens', 'reasoning'] }],
  });
  assert.equal(sanitizeAttempt(input), null);
  const fixed = { ...input, tokens: { ...input.tokens, reasoning: 0 } };
  assert.deepEqual(decodeAttempt({ ...fixed, unknownProperty: 'drop' }), { ok: true, value: fixed });
});

test('risk decoder preserves deduplication and reports the malformed list index', () => {
  const input = {
    repository: 'owner/repo',
    pullRequest: 2,
    head: 'a'.repeat(40),
    mergeBase: null,
    assessedAt: 100,
    policyRevision: 'v1',
    mode: 'advisory',
    severity: 'low',
    matchedRuleIds: [],
    gates: { requiredChecks: ['build', 'build'], migrationProofChecks: [], securityReview: false, human: false },
    missingEvidence: [],
  };
  const clean = { ...input, gates: { ...input.gates, requiredChecks: ['build'] } };
  assert.deepEqual(decodeRiskRecord(input), { ok: true, value: clean });
  assert.deepEqual(sanitizeRiskRecord(input), clean);
  const malformed = { ...input, gates: { ...input.gates, requiredChecks: ['build', true] } };
  assert.deepEqual(decodeRiskRecord(malformed), {
    ok: false,
    issues: [{ code: 'invalid_format', path: ['gates', 'requiredChecks', 1] }],
  });
});

test('decision decoders keep application-owned paths for requests and persisted envelopes', () => {
  const request = {
    id: 'release-1',
    kind: 'retry_handback',
    repository: 'owner/repo',
    issue: 1,
    branch: 'master',
    head: 'a'.repeat(40),
    evidence: [],
    scope: 'repository',
    options: [{ id: 'retry', label: 'Retry', consequence: 'Run the job again' }],
    recommended: 'retry',
    risk: 'low',
    policyVersion: '1',
    reason: 'Reason',
    provenance: 'Agent',
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-02T00:00:00.000Z',
  };
  assert.deepEqual(decodeDecisionRequest(request), { ok: true, value: request });
  assert.deepEqual(decodeDecisionRequest({ ...request, options: [request.options[0], {}] }), {
    ok: false,
    issues: [{ code: 'invalid_format', path: ['options', 1] }],
  });
  const record = {
    ...request,
    version: 1,
    status: 'pending',
    continuation: { key: 'decision:release-1', state: 'none' },
  };
  assert.deepEqual(decodeDecisionRecord(record), { ok: true, value: record });
  const invalid = { ...record, version: 0 };
  assert.deepEqual(decodeDecisionRecord(invalid), {
    ok: false,
    issues: [{ code: 'invalid_format', path: ['version'] }],
  });
  assert.equal(parseDecisionRecord(invalid), null);
});
