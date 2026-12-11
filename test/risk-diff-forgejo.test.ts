import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readRiskDiff } from '../src/agent/risk-diff.ts';
import { ForgejoForge } from '../src/forge/forgejo/index.ts';
import type { Transport } from '../src/types/forge.ts';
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
  assert.deepEqual(normalizeCompareFiles([{ filename: 'a.ts', status: 'added' }]), [{ path: 'a.ts', kind: 'added' }]);
  assert.deepEqual(normalizeListedFiles([{ filename: 'a.ts', status: 'added' }]), [{ path: 'a.ts', kind: 'added' }]);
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

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const REPO = 'owner/repo';
const PR = '/pulls/7';
const COMPARE = '/compare/' + BASE + '...' + HEAD + '?files=true';
const PAGE = (number: number) => PR + '/files?limit=50&page=' + number;
const snapshot = (count: number, head = HEAD, base = BASE) => ({
  head: { sha: head },
  merge_base: base,
  changed_files: count,
});
const UNKNOWN = { status: 'unknown', reason: 'unverified Forgejo diff' };
const modified = { filename: 'z.ts', status: 'modified' };
const listedModified = { filename: 'z.ts', status: 'changed' };
const renamed = { filename: 'b.ts', previous_filename: 'a.ts', status: 'renamed' };

function fixture(responses: unknown[]) {
  const calls: string[][] = [];
  const call: Transport = async (repo, method, path) => {
    const response = responses[calls.length];
    calls.push([repo, method, path]);
    if (response instanceof Error) throw response;
    return response;
  };
  return {
    forge: new ForgejoForge(call),
    assertCalls: (...paths: string[]) =>
      assert.deepEqual(
        calls,
        paths.map((path) => [REPO, 'GET', path]),
      ),
  };
}

test('riskDiff pins the compare and returns normalized evidence through the shared read helper', async () => {
  const f = fixture([snapshot(2), { files: [modified, renamed] }, [renamed, listedModified], snapshot(2)]);
  assert.deepEqual(await readRiskDiff(f.forge, REPO, 7, HEAD), {
    status: 'complete',
    head: HEAD,
    mergeBase: BASE,
    changes: [
      { path: 'b.ts', previousPath: 'a.ts', kind: 'renamed' },
      { path: 'z.ts', kind: 'modified' },
    ],
  });
  f.assertCalls(PR, COMPARE, PAGE(1), PR);
});

test('riskDiff reads all 120 files, even when a short page arrives before the full count', async () => {
  const files = Array.from({ length: 120 }, (_, i) => ({ filename: String(i).padStart(3, '0'), status: 'added' }));
  const counts = snapshot(files.length);
  const f = fixture([counts, { files }, files.slice(0, 40), files.slice(40, 90), files.slice(90), counts]);
  assert.deepEqual(await f.forge.riskDiff(REPO, 7, HEAD), {
    status: 'complete',
    head: HEAD,
    mergeBase: BASE,
    changes: files.map(({ filename }) => ({ path: filename, kind: 'added' })),
  });
  f.assertCalls(PR, COMPARE, PAGE(1), PAGE(2), PAGE(3), PR);
});

test('riskDiff skips file pages for a pinned, independently declared empty diff', async () => {
  const f = fixture([snapshot(0), { files: [] }, snapshot(0)]);
  assert.deepEqual(await f.forge.riskDiff(REPO, 7, HEAD), {
    status: 'complete',
    head: HEAD,
    mergeBase: BASE,
    changes: [],
  });
  f.assertCalls(PR, COMPARE, PR);
});

test('riskDiff rejects a stale head, unusable metadata and counts outside the cap before comparing', async () => {
  for (const data of [
    snapshot(1, 'c'.repeat(40)),
    snapshot(1, HEAD.toUpperCase()),
    snapshot(1, HEAD, 'master'),
    snapshot(1001),
    snapshot(-1),
    snapshot(1.5),
    { ...snapshot(1), changed_files: '1' },
    { ...snapshot(1), changed_files: undefined },
  ]) {
    const f = fixture([data]);
    assert.deepEqual(await f.forge.riskDiff(REPO, 7, HEAD), UNKNOWN);
    f.assertCalls(PR);
  }
  const f = fixture([]);
  assert.deepEqual(await f.forge.riskDiff(REPO, 7, 'master'), UNKNOWN);
  f.assertCalls();
});

test('riskDiff rejects incomplete or malformed pinned compare before listing files', async () => {
  for (const data of [
    { files: [] },
    { files: [modified, renamed] },
    { files: [{ filename: 'z.ts' }] },
    { files: [{ filename: 'b.ts', status: 'renamed' }] },
    {},
  ]) {
    const f = fixture([snapshot(1), data]);
    assert.deepEqual(await f.forge.riskDiff(REPO, 7, HEAD), UNKNOWN);
    f.assertCalls(PR, COMPARE);
  }
});

test('riskDiff rejects truncated, oversized, duplicate, malformed and differing PR file evidence', async () => {
  const different = { ...listedModified, status: 'added' };
  const duplicate = fixture([snapshot(2), { files: [modified, renamed] }, [listedModified], [listedModified]]);
  assert.deepEqual(await duplicate.forge.riskDiff(REPO, 7, HEAD), UNKNOWN);
  duplicate.assertCalls(PR, COMPARE, PAGE(1), PAGE(2));
  for (const list of [
    [],
    [listedModified, renamed],
    [{ filename: 'z.ts' }],
    [{ filename: 'z.ts', status: 'renamed' }],
    [different],
  ]) {
    const f = fixture([snapshot(1), { files: [modified] }, list]);
    assert.deepEqual(await f.forge.riskDiff(REPO, 7, HEAD), UNKNOWN);
    f.assertCalls(PR, COMPARE, PAGE(1));
  }
  const short = fixture([snapshot(2), { files: [modified, renamed] }, [listedModified], []]);
  assert.deepEqual(await short.forge.riskDiff(REPO, 7, HEAD), UNKNOWN);
  short.assertCalls(PR, COMPARE, PAGE(1), PAGE(2));
});

test('riskDiff rejects any change in the PR snapshot after collecting matching evidence', async () => {
  for (const end of [snapshot(1, 'c'.repeat(40)), snapshot(1, HEAD, 'c'.repeat(40)), snapshot(0)]) {
    const f = fixture([snapshot(1), { files: [modified] }, [listedModified], end]);
    assert.deepEqual(await readRiskDiff(f.forge, REPO, 7, HEAD), UNKNOWN);
    f.assertCalls(PR, COMPARE, PAGE(1), PR);
  }
});

test('riskDiff stops after 20 pages and emits a generic result on transport errors', async () => {
  const files = Array.from({ length: 21 }, (_, i) => ({ filename: String(i), status: 'added' }));
  const f = fixture([snapshot(files.length), { files }, ...files.map((file) => [file])]);
  assert.deepEqual(await f.forge.riskDiff(REPO, 7, HEAD), UNKNOWN);
  f.assertCalls(PR, COMPARE, ...files.slice(0, 20).map((_, i) => PAGE(i + 1)));
  const failing = fixture([snapshot(1), new Error('https://private.example/repo')]);
  assert.deepEqual(await readRiskDiff(failing.forge, REPO, 7, HEAD), UNKNOWN);
  failing.assertCalls(PR, COMPARE);
});
