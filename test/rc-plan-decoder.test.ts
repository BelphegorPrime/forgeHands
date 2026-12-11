import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeRcJournalEntry, decodeRcPlan } from '../src/release/plan-decoder.ts';

const valid = {
  repository: 'Team/App',
  tag: 'v1.2.3-rc.9',
  sourceSha: 'a'.repeat(40),
  artifactDigest: 'sha256:' + 'b'.repeat(64),
};

test('both RC boundaries produce the same normalized application value without carrying unknown fields', () => {
  const decoded = { ok: true, value: { ...valid, repository: 'team/app' } };
  assert.deepEqual(decodeRcPlan({ status: 'planned', ...valid, key: 'unused' }), decoded);
  assert.deepEqual(decodeRcJournalEntry({ version: 1, ...valid }), decoded);
  assert.equal(valid.repository, 'Team/App');
});

test('plan and journal envelopes have distinct, stable decoder errors', () => {
  assert.deepEqual(decodeRcPlan([]), { ok: false, issues: [{ path: [], code: 'invalid_type' }] });
  assert.deepEqual(decodeRcPlan({ ...valid, status: 'blocked' }), {
    ok: false,
    issues: [{ path: ['status'], code: 'unexpected_value' }],
  });
  assert.deepEqual(decodeRcJournalEntry({ ...valid, version: 2 }), {
    ok: false,
    issues: [{ path: ['version'], code: 'unexpected_value' }],
  });
});

test('shape errors report only the field path and the app-owned error code', () => {
  const malformed = [
    ['repository', 7, 'invalid_type'],
    ['tag', '../tag', 'invalid_format'],
    ['sourceSha', '0'.repeat(40), 'invalid_format'],
    ['artifactDigest', 'sha256:wrong', 'invalid_format'],
  ];
  for (const [field, value, code] of malformed) {
    const input = { ...valid, [String(field)]: value };
    const error = { ok: false, issues: [{ path: [field], code }] };
    assert.deepEqual(decodeRcPlan({ status: 'planned', ...input }), error);
    assert.deepEqual(decodeRcJournalEntry({ version: 1, ...input }), error);
  }
});
