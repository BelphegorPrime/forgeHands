import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeCompareFiles, normalizeListedFiles, sameChanges } from '../src/forge/forgejo/risk-diff.ts';
import type { RiskChange } from '../src/agent/risk-rules.ts';

test('normalizeCompareFiles maps added status to kind added', () => {
  assert.deepEqual(normalizeCompareFiles([{ filename: 'a.ts', status: 'added' }]), [{ path: 'a.ts', kind: 'added' }]);
});

test('normalizeCompareFiles maps modified status to kind modified', () => {
  assert.deepEqual(normalizeCompareFiles([{ filename: 'a.ts', status: 'modified' }]), [
    { path: 'a.ts', kind: 'modified' },
  ]);
});

test('normalizeCompareFiles maps deleted status to kind deleted', () => {
  assert.deepEqual(normalizeCompareFiles([{ filename: 'a.ts', status: 'deleted' }]), [
    { path: 'a.ts', kind: 'deleted' },
  ]);
});

test('normalizeCompareFiles maps renamed status to path and previousPath', () => {
  assert.deepEqual(normalizeCompareFiles([{ filename: 'b.ts', status: 'renamed', previous_filename: 'a.ts' }]), [
    { path: 'b.ts', previousPath: 'a.ts', kind: 'renamed' },
  ]);
});

test('normalizeCompareFiles returns null for missing status', () => {
  assert.equal(normalizeCompareFiles([{ filename: 'a.ts' }]), null);
});

test('normalizeCompareFiles rejects unknown statuses changed copied unchanged empty string 5 toString', () => {
  for (const status of ['changed', 'copied', 'unchanged', '', 5, 'toString']) {
    assert.equal(normalizeCompareFiles([{ filename: 'a.ts', status }]), null);
  }
});

test('normalizeCompareFiles rejects rename without previous_filename', () => {
  assert.equal(normalizeCompareFiles([{ filename: 'b.ts', status: 'renamed' }]), null);
});

test('normalizeCompareFiles rejects rename with same previous_filename', () => {
  assert.equal(normalizeCompareFiles([{ filename: 'a.ts', status: 'renamed', previous_filename: 'a.ts' }]), null);
});

test('normalizeCompareFiles rejects previous_filename old on an added entry', () => {
  assert.equal(normalizeCompareFiles([{ filename: 'a.ts', status: 'added', previous_filename: 'old' }]), null);
});

test('normalizeCompareFiles rejects non-array inputs undefined object string', () => {
  assert.equal(normalizeCompareFiles(undefined), null);
  assert.equal(normalizeCompareFiles({}), null);
  assert.equal(normalizeCompareFiles('x'), null);
});

test('normalizeCompareFiles rejects entry null or array', () => {
  assert.equal(normalizeCompareFiles([null]), null);
  assert.equal(normalizeCompareFiles([[]]), null);
});

test('normalizeCompareFiles rejects bad paths ../x a/../b /x empty NUL', () => {
  for (const path of ['../x', 'a/../b', '/x', '', 'a\0b']) {
    assert.equal(normalizeCompareFiles([{ filename: path, status: 'added' }]), null);
  }
});

test('normalizeCompareFiles does not copy patch field into result', () => {
  assert.deepEqual(normalizeCompareFiles([{ filename: 'a.ts', status: 'added', patch: '+x' }]), [
    { path: 'a.ts', kind: 'added' },
  ]);
});

test('normalizeCompareFiles empty array returns empty array', () => {
  assert.deepEqual(normalizeCompareFiles([]), []);
});

test('normalizeListedFiles maps changed to kind modified', () => {
  assert.deepEqual(normalizeListedFiles([{ filename: 'a.ts', status: 'changed' }]), [
    { path: 'a.ts', kind: 'modified' },
  ]);
});

test('normalizeListedFiles returns null for changed in normalizeCompareFiles', () => {
  assert.equal(normalizeCompareFiles([{ filename: 'a.ts', status: 'changed' }]), null);
});

test('normalizeListedFiles maps the four normal statuses', () => {
  assert.deepEqual(normalizeListedFiles([{ filename: 'a.ts', status: 'added' }]), [{ path: 'a.ts', kind: 'added' }]);
  assert.deepEqual(normalizeListedFiles([{ filename: 'a.ts', status: 'modified' }]), [
    { path: 'a.ts', kind: 'modified' },
  ]);
  assert.deepEqual(normalizeListedFiles([{ filename: 'a.ts', status: 'deleted' }]), [
    { path: 'a.ts', kind: 'deleted' },
  ]);
  assert.deepEqual(normalizeListedFiles([{ filename: 'b.ts', status: 'renamed', previous_filename: 'a.ts' }]), [
    { path: 'b.ts', previousPath: 'a.ts', kind: 'renamed' },
  ]);
});

test('normalizeListedFiles maps renamed to path and previousPath', () => {
  assert.deepEqual(normalizeListedFiles([{ filename: 'b.ts', status: 'renamed', previous_filename: 'a.ts' }]), [
    { path: 'b.ts', previousPath: 'a.ts', kind: 'renamed' },
  ]);
});

test('normalizeListedFiles returns null for copied', () => {
  assert.equal(normalizeListedFiles([{ filename: 'a.ts', status: 'copied' }]), null);
});

test('normalizeListedFiles returns null for previous_filename old on changed entry', () => {
  assert.equal(normalizeListedFiles([{ filename: 'a.ts', status: 'changed', previous_filename: 'old' }]), null);
});

test('normalizeListedFiles rejects bad path ../x', () => {
  assert.equal(normalizeListedFiles([{ filename: '../x', status: 'added' }]), null);
});

test('normalizeListedFiles returns null for non-array input', () => {
  assert.equal(normalizeListedFiles(undefined), null);
  assert.equal(normalizeListedFiles({}), null);
  assert.equal(normalizeListedFiles('x'), null);
});

test('normalizeListedFiles empty array returns empty array', () => {
  assert.deepEqual(normalizeListedFiles([]), []);
});

test('both normalize functions return null for duplicate filename', () => {
  const dup = [
    { filename: 'a.ts', status: 'added' },
    { filename: 'a.ts', status: 'modified' },
  ];
  assert.equal(normalizeCompareFiles(dup), null);
  assert.equal(normalizeListedFiles(dup), null);
});

test('both normalize functions return null when a previous_filename equals another entry filename', () => {
  const rename = [
    { filename: 'b.ts', status: 'renamed', previous_filename: 'a.ts' },
    { filename: 'a.ts', status: 'added' },
  ];
  assert.equal(normalizeCompareFiles(rename), null);
  assert.equal(normalizeListedFiles(rename), null);
});

test('both normalize functions return null for two renames with the same previous_filename', () => {
  const dup = [
    { filename: 'b.ts', status: 'renamed', previous_filename: 'a.ts' },
    { filename: 'c.ts', status: 'renamed', previous_filename: 'a.ts' },
  ];
  assert.equal(normalizeCompareFiles(dup), null);
  assert.equal(normalizeListedFiles(dup), null);
});

test('output is sorted by path regardless of input order', () => {
  const a = [
    { filename: 'b.ts', status: 'added' },
    { filename: 'a.ts', status: 'added' },
  ];
  assert.deepEqual(normalizeCompareFiles(a), [
    { path: 'a.ts', kind: 'added' },
    { path: 'b.ts', kind: 'added' },
  ]);
  assert.deepEqual(normalizeListedFiles(a), [
    { path: 'a.ts', kind: 'added' },
    { path: 'b.ts', kind: 'added' },
  ]);
});

test('output is sorted by path across mixed entries regardless of input order', () => {
  const input = [
    { filename: 'c.ts', status: 'renamed', previous_filename: 'a.ts' },
    { filename: 'b.ts', status: 'modified' },
    { filename: 'a.ts', status: 'added' },
  ];
  // 'a.ts' is the rename's previous_filename, so this is rejected; use a non-colliding rename instead
  const input2 = [
    { filename: 'c.ts', status: 'renamed', previous_filename: 'd.ts' },
    { filename: 'b.ts', status: 'modified' },
    { filename: 'a.ts', status: 'added' },
  ];
  assert.equal(normalizeCompareFiles(input), null);
  assert.deepEqual(normalizeCompareFiles(input2), [
    { path: 'a.ts', kind: 'added' },
    { path: 'b.ts', kind: 'modified' },
    { path: 'c.ts', previousPath: 'd.ts', kind: 'renamed' },
  ]);
  assert.deepEqual(normalizeListedFiles(input2), [
    { path: 'a.ts', kind: 'added' },
    { path: 'b.ts', kind: 'modified' },
    { path: 'c.ts', previousPath: 'd.ts', kind: 'renamed' },
  ]);
});

test('sameChanges true for equal lists in different order', () => {
  const a: RiskChange[] = [
    { path: 'b.ts', kind: 'added' },
    { path: 'a.ts', kind: 'modified' },
  ];
  const b: RiskChange[] = [
    { path: 'a.ts', kind: 'modified' },
    { path: 'b.ts', kind: 'added' },
  ];
  assert.equal(sameChanges(a, b), true);
});

test('sameChanges false for different length', () => {
  const a: RiskChange[] = [{ path: 'a.ts', kind: 'added' }];
  const b: RiskChange[] = [
    { path: 'a.ts', kind: 'added' },
    { path: 'b.ts', kind: 'modified' },
  ];
  assert.equal(sameChanges(a, b), false);
});

test('sameChanges false for different kind', () => {
  const a: RiskChange[] = [{ path: 'a.ts', kind: 'added' }];
  const b: RiskChange[] = [{ path: 'a.ts', kind: 'modified' }];
  assert.equal(sameChanges(a, b), false);
});

test('sameChanges false for different previousPath', () => {
  const a: RiskChange[] = [{ path: 'b.ts', kind: 'renamed', previousPath: 'a.ts' }];
  const b: RiskChange[] = [{ path: 'b.ts', kind: 'renamed', previousPath: 'c.ts' }];
  assert.equal(sameChanges(a, b), false);
});

test('sameChanges does not mutate its arguments', () => {
  const a: RiskChange[] = [
    { path: 'b.ts', kind: 'added' },
    { path: 'a.ts', kind: 'modified' },
  ];
  const b: RiskChange[] = [
    { path: 'a.ts', kind: 'modified' },
    { path: 'b.ts', kind: 'added' },
  ];
  const aBefore = JSON.parse(JSON.stringify(a));
  const bBefore = JSON.parse(JSON.stringify(b));
  assert.equal(sameChanges(a, b), true);
  assert.deepEqual(a, aBefore);
  assert.deepEqual(b, bBefore);
});

test('both normalize functions reject class instance entries', () => {
  class PlainEntry {
    filename = 'a.ts';
    status = 'added';
  }
  assert.equal(normalizeCompareFiles([new PlainEntry()]), null);
  assert.equal(normalizeListedFiles([new PlainEntry()]), null);
});

test('both normalize functions accept null-prototype records and ordinary records without previous_filename', () => {
  const nullProto = Object.assign(Object.create(null), { filename: 'a.ts', status: 'added' });
  assert.deepEqual(normalizeCompareFiles([nullProto]), [{ path: 'a.ts', kind: 'added' }]);
  assert.deepEqual(normalizeListedFiles([nullProto]), [{ path: 'a.ts', kind: 'added' }]);
  assert.deepEqual(normalizeCompareFiles([{ filename: 'a.ts', status: 'added' }]), [
    { path: 'a.ts', kind: 'added' },
  ]);
  assert.deepEqual(normalizeListedFiles([{ filename: 'a.ts', status: 'added' }]), [
    { path: 'a.ts', kind: 'added' },
  ]);
});

test('both normalize functions reject added entry with empty previous_filename', () => {
  assert.equal(normalizeCompareFiles([{ filename: 'a.ts', status: 'added', previous_filename: '' }]), null);
  assert.equal(normalizeListedFiles([{ filename: 'a.ts', status: 'added', previous_filename: '' }]), null);
  assert.equal(normalizeListedFiles([{ filename: 'a.ts', status: 'changed', previous_filename: '' }]), null);
});

test('both normalize functions reject added entry with explicit undefined previous_filename', () => {
  assert.equal(normalizeCompareFiles([{ filename: 'a.ts', status: 'added', previous_filename: undefined }]), null);
  assert.equal(normalizeListedFiles([{ filename: 'a.ts', status: 'added', previous_filename: undefined }]), null);
  assert.equal(normalizeListedFiles([{ filename: 'a.ts', status: 'changed', previous_filename: undefined }]), null);
});
