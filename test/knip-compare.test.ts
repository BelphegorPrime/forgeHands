import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../tools/compare-knip.mjs', import.meta.url));

function compare(base: unknown, head: unknown) {
  const temp = mkdtempSync(join(tmpdir(), 'knip-compare-'));
  try {
    const basePath = join(temp, 'base.json');
    const headPath = join(temp, 'head.json');
    writeFileSync(basePath, typeof base === 'string' ? base : JSON.stringify(base));
    writeFileSync(headPath, typeof head === 'string' ? head : JSON.stringify(head));
    return spawnSync(process.execPath, [cli, basePath, headPath], { encoding: 'utf8' });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

test('Knip compares category, file and symbol even when counts are unchanged', () => {
  const base = {
    issues: [
      { file: 'a.ts', exports: [{ name: 'replaced' }, { name: 'unchanged', line: 1 }] },
      { file: 'b.ts', exports: [{ name: 'sameName' }] },
      { file: 'b.ts', types: [{ name: 'oldType' }] },
    ],
  };
  const head = {
    issues: [
      { file: 'a.ts', exports: [{ name: 'newExport' }, { name: 'unchanged', line: 9, col: 3, pos: 100 }] },
      { file: 'c.ts', exports: [{ name: 'sameName' }] },
      { file: 'b.ts', types: [{ name: 'sameName' }] },
    ],
  };
  const result = compare(base, head);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /findings \(3\)/);
  assert.match(result.stdout, /exports: "a.ts" — "newExport"/);
  assert.match(result.stdout, /exports: "c.ts" — "sameName"/);
  assert.match(result.stdout, /types: "b.ts" — "sameName"/);
  assert.doesNotMatch(result.stdout, /unchanged|replaced/);
});

test('Knip ignores suppressed findings, owner changes, duplicate positions and report order', () => {
  const base = {
    issues: [
      { file: 'a.ts', owners: [{ name: '@team' }], files: [{ name: 'a.ts' }] },
      { file: 'b.ts', duplicates: [[{ name: 'first', line: 5 }, { name: 'second' }]] },
    ],
  };
  const head = {
    issues: [
      { file: 'b.ts', duplicates: [[{ name: 'second' }, { name: 'first', line: 7 }, { name: 'first', line: 9 }]] },
      { file: 'a.ts', owners: [], files: [{ name: 'a.ts' }] },
    ],
    suppressed: [{ file: 'hidden.ts', files: [{ name: 'hidden.ts' }] }],
  };
  const result = compare(base, head);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'No new Knip production findings.');
});

test('Knip reports a new file and distinguishes same-named members in different namespaces', () => {
  const result = compare(
    { issues: [{ file: 'a.ts', enumMembers: [{ name: 'item', namespace: 'Old' }] }] },
    {
      issues: [
        { file: 'a.ts', enumMembers: [{ name: 'item', namespace: 'New' }] },
        { file: 'new.ts', files: [{ name: 'new.ts' }] },
      ],
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /enumMembers: "a.ts" — "New.item"/);
  assert.match(result.stdout, /files: "new.ts"$/m);
});

test('Knip malformed JSON or report shape fails with a filename and a clear error', () => {
  for (const [base, head, expected] of [
    ['{', { issues: [] }, /base\.json:/],
    [{}, { issues: [] }, /base\.json: expected an issues array/],
    [{ issues: [] }, { issues: [{ file: 'a.ts', exports: [null] }] }, /head\.json: expected a named symbol/],
  ] as const) {
    const result = compare(base, head);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Cannot compare Knip reports:/);
    assert.match(result.stderr, expected);
  }
  const usage = spawnSync(process.execPath, [cli], { encoding: 'utf8' });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /Usage:/);
});
