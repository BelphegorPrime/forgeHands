import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeBlockingFinding, parseReviewEvidence } from '../src/agent/review-evidence.ts';
import { decodeScopeRequest, parseScopeRequest } from '../src/agent/scope-request.ts';

test('scope text decoder reports a field path without echoing an invalid input; the parser still returns null', () => {
  const valid = 'Needs files: src/a.ts, src/a.ts — add coverage';
  assert.deepEqual(decodeScopeRequest(valid), { ok: true, value: { paths: ['src/a.ts'], reason: 'add coverage' } });
  assert.deepEqual(parseScopeRequest(valid), { paths: ['src/a.ts'], reason: 'add coverage' });
  const invalid = 'Needs files: src/a.ts, ../outside — add coverage';
  assert.deepEqual(decodeScopeRequest(invalid), {
    ok: false,
    issues: [{ code: 'invalid_format', path: ['paths', 1] }],
  });
  assert.equal(parseScopeRequest(invalid), null);
  assert.deepEqual(decodeScopeRequest(null), {
    ok: false,
    issues: [{ code: 'invalid_type', path: [] }],
  });
});

test('blocking finding decoder normalizes structure without changing first-seen production ordering', () => {
  assert.deepEqual(decodeBlockingFinding('./src/a.ts | Error   handling'), {
    ok: true,
    value: { file: 'src/a.ts', title: 'error handling', key: '["src/a.ts","error handling"]' },
  });
  assert.deepEqual(decodeBlockingFinding('../a.ts | Error handling'), {
    ok: false,
    issues: [{ code: 'invalid_format', path: ['file'] }],
  });
  const first = 'Blocking finding: ./src/a.ts | Error   handling';
  const review = parseReviewEvidence(
    [first, 'Blocking finding: src/a.ts | ERROR HANDLING', 'Blocking finding: ../a.ts | Invalid'].join('\n'),
  );
  assert.equal(review.findings.length, 1);
  assert.equal(review.findings[0]?.quote, first);
});
