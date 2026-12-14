import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../tools/catalog-assess.ts', import.meta.url));
const fixtures = fileURLToPath(new URL('./fixtures/catalog-assess/', import.meta.url));
const trusted = join(fixtures, 'trusted.json');
const suggestion = join(fixtures, 'suggestion.json');
const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 5000 });

test('offline CLI produces a report with distinct source and implementation evidence', () => {
  const r = run(trusted, suggestion);
  assert.equal(r.status, 0, r.stderr);
  const x = JSON.parse(r.stdout);
  assert.equal(x.relationship, 'partially-superseded');
  assert.equal(x.implementation, 'partial');
  assert.deepEqual(x.remaining, ['report']);
  assert.deepEqual(
    x.sources.map(({ id }: { id: string }) => id),
    ['checked-decision', 'checked-head'],
  );
});

test('offline CLI separates stale or invented suggestions from invalid input', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-offline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const proposal = join(dir, 'suggest.json');
  const valid = JSON.parse(readFileSync(suggestion, 'utf8'));
  writeFileSync(proposal, JSON.stringify({ ...valid, citations: ['fabricated'], close: true }));
  const rejected = run(trusted, proposal);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.equal(JSON.parse(rejected.stdout).kind, 'unknown');
  writeFileSync(proposal, ' '.repeat(128 * 1024 + 1));
  assert.equal(run(trusted, proposal).status, 2);
  assert.equal(run(dir, suggestion).status, 2);
  assert.equal(run(suggestion, trusted).status, 2);
  assert.equal(run().status, 2);
});
