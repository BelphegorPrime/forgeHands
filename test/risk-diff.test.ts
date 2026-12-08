import assert from 'node:assert/strict';
import test from 'node:test';
import { readRiskDiff } from '../src/agent/risk-diff.ts';
import type { Forge } from '../src/types/forge.ts';
import type { RiskDiff } from '../src/agent/risk-rules.ts';

const repository = 'owner/repo';
const head = 'a'.repeat(40);
const mergeBase = 'b'.repeat(40);

function forgeWith(riskDiff: Forge['riskDiff']): Forge {
  return { kind: 'forgejo', riskDiff } as unknown as Forge;
}

function completeDiff(h: string = head, m: string = mergeBase): RiskDiff {
  return { status: 'complete', head: h, mergeBase: m, changes: [] };
}

test('missing riskDiff capability yields unknown diff', async () => {
  const result = await readRiskDiff(forgeWith(undefined), repository, 1, head);
  assert.deepEqual(result, { status: 'unknown', reason: 'provider has no riskDiff' });
});

test('riskDiff that rejects yields unknown diff', async () => {
  const f = forgeWith(async () => { throw new Error('boom'); });
  const result = await readRiskDiff(f, repository, 1, head);
  assert.deepEqual(result, { status: 'unknown', reason: 'read failed' });
});

test('wrong head echoed yields malformed diff', async () => {
  const f = forgeWith(async () => completeDiff('c'.repeat(40)));
  const result = await readRiskDiff(f, repository, 1, head);
  assert.deepEqual(result, { status: 'unknown', reason: 'malformed diff' });
});

test('renamed change without previousPath yields malformed diff', async () => {
  const f = forgeWith(async () => ({
    status: 'complete',
    head,
    mergeBase,
    changes: [{ path: 'a.txt', kind: 'renamed' as const }],
  }));
  const result = await readRiskDiff(f, repository, 1, head);
  assert.deepEqual(result, { status: 'unknown', reason: 'malformed diff' });
});

test('non-array changes yields malformed diff', async () => {
  const f = forgeWith(async () => ({
    status: 'complete',
    head,
    mergeBase,
    changes: 'not an array',
  } as unknown as RiskDiff));
  const result = await readRiskDiff(f, repository, 1, head);
  assert.deepEqual(result, { status: 'unknown', reason: 'malformed diff' });
});

test('valid complete diff passes through unchanged', async () => {
  const d: RiskDiff = { status: 'complete', head, mergeBase, changes: [{ path: 'src/a.ts', kind: 'added' }] };
  const f = forgeWith(async () => d);
  const result = await readRiskDiff(f, repository, 1, head);
  assert.deepEqual(result, d);
});

test('unknown diff passes through unchanged', async () => {
  const d: RiskDiff = { status: 'unknown', reason: 'forge-error' };
  const f = forgeWith(async () => d);
  const result = await readRiskDiff(f, repository, 1, head);
  assert.deepEqual(result, d);
});
