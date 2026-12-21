import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AuditInput, AuditSnapshot } from '#src/store/audit.js';
import { AuditLedger, verifyAuditChain } from '#src/store/audit-ledger.js';
import { JobStore } from '#src/store/jobs.js';

const T0 = Date.UTC(2026, 0, 1);
const NOW = T0 + 60 * 60 * 1000;

function input(n: number): AuditInput {
  return {
    sourceKey: { producer: 'forgejo', repository: 'marcel/forgehands', review: n },
    correlationId: 'marcel/forgehands#pr12',
    repository: 'marcel/forgehands',
    pullRequest: 12,
    actor: 'agent',
    source: 'forgejo',
    type: 'review',
    outcome: 'accepted',
    reasonCode: 'accepted',
    occurredAt: T0 + n * 1000,
  };
}

// Stage and commit records the way a write does: stage, prepare the batch, then commit it after a successful rename.
function commitRecords(ledger: AuditLedger, from: number, count: number): void {
  for (let n = from; n < from + count; n += 1) {
    assert.ok(ledger.recordAudit(input(n)));
    ledger.commit(ledger.prepare(NOW));
  }
}

function chainedSnapshot(count = 3): AuditSnapshot {
  const ledger = new AuditLedger();
  commitRecords(ledger, 1, count);
  return ledger.snapshot();
}

// The file is read back through load(), so every tampering below is seen the way a restart sees it.
type Raw = { events: Record<string, unknown>[]; gaps: unknown[]; highWaterSequence: number; chainHead?: unknown };

function asFile(snapshot: AuditSnapshot): Raw {
  return JSON.parse(JSON.stringify(snapshot));
}

function reload(file: Raw): AuditSnapshot {
  const ledger = new AuditLedger();
  ledger.load(JSON.parse(JSON.stringify(file)), NOW);
  return ledger.snapshot();
}

test('a chained ledger verifies as verified after a restart', () => {
  const reloaded = reload(asFile(chainedSnapshot(3)));
  const verification = verifyAuditChain(reloaded);
  assert.equal(verification.verdict, 'verified');
  assert.equal(verification.chainedEvents, 3);
  assert.equal(verification.legacyEvents, 0);
  assert.deepEqual(verification.problems, []);
});

test('each chained record links to the record before it and the head is the newest link', () => {
  const snapshot = chainedSnapshot(3);
  assert.equal(snapshot.events[0]?.chainPrevious, '0'.repeat(64));
  assert.equal(snapshot.events[1]?.chainPrevious, snapshot.events[0]?.chainHash);
  assert.equal(snapshot.events[2]?.chainPrevious, snapshot.events[1]?.chainHash);
  assert.equal(snapshot.chainHead, snapshot.events[2]?.chainHash);
});

test('an edited anchored record is reported as a hash mismatch and the verifier does not change the snapshot', () => {
  const file = asFile(chainedSnapshot(3));
  file.events[1].outcome = 'rejected';
  const reloaded = reload(file);
  const before = JSON.stringify(reloaded);
  const verification = verifyAuditChain(reloaded);
  assert.equal(verification.verdict, 'broken');
  assert.deepEqual(verification.problems, [{ code: 'hash_mismatch', sequence: 2 }]);
  assert.equal(JSON.stringify(reloaded), before);
});

test('a deleted middle record is reported as a broken link to the record after it', () => {
  const file = asFile(chainedSnapshot(3));
  file.events.splice(1, 1);
  const verification = verifyAuditChain(reload(file));
  assert.equal(verification.verdict, 'broken');
  assert.deepEqual(verification.problems, [{ code: 'link_broken', sequence: 3 }]);
});

test('a reordered pair of records is reported as broken', () => {
  const file = asFile(chainedSnapshot(3));
  [file.events[0], file.events[1]] = [file.events[1], file.events[0]];
  const verification = verifyAuditChain(reload(file));
  assert.equal(verification.verdict, 'broken');
  assert.ok(verification.problems.length > 0);
});

test('a truncated tail is reported as a head mismatch while the head is kept', () => {
  const file = asFile(chainedSnapshot(3));
  file.events.pop();
  const verification = verifyAuditChain(reload(file));
  assert.equal(verification.verdict, 'broken');
  assert.deepEqual(verification.problems, [{ code: 'head_mismatch', sequence: 2 }]);
});

test('a malformed chain value is dropped on load, and the chain then reports the break', () => {
  const file = asFile(chainedSnapshot(3));
  file.events[1].chainHash = 'not-a-digest';
  const verification = verifyAuditChain(reload(file));
  assert.equal(verification.verdict, 'broken');
  assert.equal(verification.chainedEvents, 2);
});

test('a legacy log without links is reported as unverified, not as an error', () => {
  const file = asFile(chainedSnapshot(3));
  for (const event of file.events) {
    delete event.chainPrevious;
    delete event.chainHash;
  }
  delete file.chainHead;
  const verification = verifyAuditChain(reload(file));
  assert.equal(verification.verdict, 'unverified');
  assert.equal(verification.legacyEvents, 3);
  assert.equal(verification.chainedEvents, 0);
  assert.deepEqual(verification.problems, []);
});

test('a ledger with no audit section at all is reported as unverified through its legacy gap', () => {
  const ledger = new AuditLedger();
  ledger.load(undefined, NOW);
  const verification = verifyAuditChain(ledger.snapshot());
  assert.equal(verification.verdict, 'unverified');
  assert.equal(verification.legacyEvents, 0);
});

test('records chained after a legacy log verify as unverified with the legacy count, and the new chain is clean', () => {
  const legacy = asFile(chainedSnapshot(2));
  for (const event of legacy.events) {
    delete event.chainPrevious;
    delete event.chainHash;
  }
  delete legacy.chainHead;
  const ledger = new AuditLedger();
  ledger.load(JSON.parse(JSON.stringify(legacy)), NOW);
  commitRecords(ledger, 10, 2);
  const verification = verifyAuditChain(ledger.snapshot());
  assert.equal(verification.verdict, 'unverified');
  assert.equal(verification.legacyEvents, 2);
  assert.equal(verification.chainedEvents, 2);
  assert.deepEqual(verification.problems, []);
});

test('a link stripped from a record after a chained one is reported as unchained after the chain', () => {
  const file = asFile(chainedSnapshot(3));
  delete file.events[1].chainPrevious;
  delete file.events[1].chainHash;
  const verification = verifyAuditChain(reload(file));
  assert.equal(verification.verdict, 'broken');
  assert.ok(verification.problems.some((problem) => problem.code === 'unchained_after_chain'));
});

test('a rotated prefix keeps the chain verifiable because the first retained record is only anchored', () => {
  const file = asFile(chainedSnapshot(3));
  file.events.shift();
  const verification = verifyAuditChain(reload(file));
  assert.equal(verification.verdict, 'verified');
  assert.equal(verification.chainedEvents, 2);
});

test('a ledger file written by the store verifies after a restart through the store load path', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-chain-'));
  try {
    const file = join(dir, 'jobs.json');
    const store = new JobStore(file, { error() {} });
    assert.ok(store.recordAudit(input(1)));
    await store.write(NOW);
    assert.ok(store.recordAudit(input(2)));
    await store.write(NOW + 1000);
    const reloaded = new JobStore(file, { error() {} });
    await reloaded.load(NOW + 2000);
    const verification = verifyAuditChain(reloaded.auditSnapshot());
    assert.equal(verification.verdict, 'verified');
    assert.equal(verification.chainedEvents, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
