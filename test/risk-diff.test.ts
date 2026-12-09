import assert from 'node:assert/strict';
import test from 'node:test';
import { readRiskDiff } from '../src/agent/risk-diff.ts';
import type { Forge } from '../src/types/forge.ts';

const forge = { kind: 'forgejo' } as unknown as Forge;

test('a provider with no riskDiff answers unknown', async () => {
  assert.deepEqual(await readRiskDiff(forge, 'owner/repo', 1, 'h'.repeat(40)), {
    status: 'unknown',
    reason: 'provider has no riskDiff',
  });
});

test('a read that throws answers unknown without leaking the error text', async () => {
  const failing = {
    kind: 'forgejo',
    riskDiff: () => Promise.reject(new Error('https://secret.example/x')),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(failing, 'owner/repo', 1, 'h'.repeat(40)), {
    status: 'unknown',
    reason: 'read failed',
  });
});
