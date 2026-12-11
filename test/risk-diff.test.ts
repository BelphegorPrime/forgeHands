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

test('a complete diff echoing a different head than requested answers unknown as malformed', async () => {
  const echo = {
    kind: 'forgejo',
    riskDiff: () =>
      Promise.resolve({
        status: 'complete',
        head: 'c'.repeat(40),
        mergeBase: 'b'.repeat(40),
        changes: [{ path: 'a.ts', kind: 'modified' }],
      }),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(echo, 'owner/repo', 1, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'malformed diff',
  });
});

test('a valid complete diff is returned unchanged', async () => {
  const valid = {
    status: 'complete',
    head: 'a'.repeat(40),
    mergeBase: 'b'.repeat(40),
    changes: [
      { path: 'a.ts', kind: 'modified' },
      { path: 'b.ts', previousPath: 'c.ts', kind: 'renamed' },
    ],
  };
  const provider = {
    kind: 'forgejo',
    riskDiff: () => Promise.resolve(valid),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(provider, 'owner/repo', 1, 'a'.repeat(40)), valid);
});

test('a renamed change without previousPath answers unknown as malformed', async () => {
  const malformed = {
    kind: 'forgejo',
    riskDiff: () =>
      Promise.resolve({
        status: 'complete',
        head: 'a'.repeat(40),
        mergeBase: 'b'.repeat(40),
        changes: [{ path: 'b.ts', kind: 'renamed' }],
      }),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(malformed, 'owner/repo', 1, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'malformed diff',
  });
});

test('a changes field that is not an array answers unknown as malformed', async () => {
  const malformed = {
    kind: 'forgejo',
    riskDiff: () =>
      Promise.resolve({
        status: 'complete',
        head: 'a'.repeat(40),
        mergeBase: 'b'.repeat(40),
        changes: {},
      }),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(malformed, 'owner/repo', 1, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'malformed diff',
  });
});

test('a mergeBase that is not a 40-hex SHA answers unknown as malformed', async () => {
  const malformed = {
    kind: 'forgejo',
    riskDiff: () =>
      Promise.resolve({
        status: 'complete',
        head: 'a'.repeat(40),
        mergeBase: 'abc',
        changes: [],
      }),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(malformed, 'owner/repo', 1, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'malformed diff',
  });
});

test('an unknown result with a reason is returned unchanged', async () => {
  const provider = {
    kind: 'forgejo',
    riskDiff: () => Promise.resolve({ status: 'unknown', reason: 'too many files' }),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(provider, 'owner/repo', 1, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'too many files',
  });
});

test('an unknown result without a reason answers unknown as malformed', async () => {
  const provider = {
    kind: 'forgejo',
    riskDiff: () => Promise.resolve({ status: 'unknown' }),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(provider, 'owner/repo', 1, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'malformed diff',
  });
});

test('a null result answers unknown as malformed', async () => {
  const provider = {
    kind: 'forgejo',
    riskDiff: () => Promise.resolve(null),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(provider, 'owner/repo', 1, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'malformed diff',
  });
});

test('an unrecognized result status answers unknown as malformed', async () => {
  const provider = {
    kind: 'forgejo',
    riskDiff: () => Promise.resolve({ status: 'unrecognized', reason: 'not a supported status' }),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(provider, 'owner/repo', 1, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'malformed diff',
  });
});
