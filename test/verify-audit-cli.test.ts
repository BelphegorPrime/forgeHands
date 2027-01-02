import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { JobStore, LEDGER_VERSION } from '#src/store/jobs.js';

const cli = fileURLToPath(new URL('../tools/verify-audit.ts', import.meta.url));
const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 20_000 });
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2020, 0, 1);

const dir = mkdtempSync(join(tmpdir(), 'verify-audit-'));
after(() => rmSync(dir, { recursive: true, force: true }));

type Ledger = { version: number; audit?: { events: Record<string, unknown>[]; chainHead?: string } };

// A ledger the store itself wrote, years before the test runs: three records, ten days apart.
const written = join(dir, 'written.json');
const store = new JobStore(written, { error() {} });
for (let n = 1; n <= 3; n += 1) {
  const now = T0 + n * 10 * DAY;
  assert.ok(
    store.recordAudit({
      sourceKey: { producer: 'forgejo', repository: 'marcel/forgehands', review: n },
      correlationId: 'marcel/forgehands#pr12',
      repository: 'marcel/forgehands',
      pullRequest: 12,
      actor: 'agent',
      source: 'forgejo',
      type: 'review',
      outcome: 'accepted',
      reasonCode: 'accepted',
      occurredAt: now,
    }),
  );
  await store.write(now);
}

function check(change: (ledger: Ledger & { audit: NonNullable<Ledger['audit']> }) => void) {
  const ledger = JSON.parse(readFileSync(written, 'utf8'));
  change(ledger);
  const file = join(dir, 'changed.json');
  writeFileSync(file, JSON.stringify(ledger));
  const result = run(file);
  return { status: result.status, report: JSON.parse(result.stdout) };
}

test('verify-audit checks every record of an old backup and leaves the file and its directory alone', () => {
  const before = readFileSync(written);
  const entries = readdirSync(dir);
  const result = run(written);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.verdict, 'verified');
  assert.equal(report.chainedEvents, 3);
  assert.equal(report.uncheckedEvents, 0);
  assert.equal(report.firstSequence, 1);
  assert.equal(report.lastSequence, 3);
  assert.equal(report.chainHead, JSON.parse(before.toString()).audit.chainHead);
  assert.deepEqual(readFileSync(written), before);
  assert.deepEqual(readdirSync(dir), entries);
});

test('verify-audit reports an edited, deleted, reordered or truncated record as broken', () => {
  const changes: Record<string, Parameters<typeof check>[0]> = {
    edited: ({ audit }) => void (audit.events[0].outcome = 'rejected'),
    deleted: ({ audit }) => void audit.events.splice(1, 1),
    reordered: ({ audit }) => void audit.events.reverse(),
    truncated: ({ audit }) => void audit.events.pop(),
  };
  for (const [name, change] of Object.entries(changes)) {
    const { status, report } = check(change);
    assert.equal(status, 1, name);
    assert.equal(report.verdict, 'broken', name);
    assert.ok(report.problems.length > 0, name);
  }
});

test('verify-audit reports a tail cut off together with the stored head as broken', () => {
  const { status, report } = check(({ audit }) => {
    audit.events.pop();
    delete audit.chainHead;
  });
  assert.equal(status, 1);
  assert.equal(report.verdict, 'broken');
  assert.deepEqual(report.notes, ['head_missing']);
});

test('verify-audit does not call a timeline verified when nothing in it is chained', () => {
  const emptied = check(({ audit }) => void (audit.events = []));
  assert.equal(emptied.status, 1);
  assert.equal(emptied.report.verdict, 'unverified');
  assert.deepEqual(emptied.report.notes, ['no_chained_records']);

  const legacy = check(({ audit }) => {
    for (const event of audit.events) {
      delete event.chainPrevious;
      delete event.chainHash;
    }
    delete audit.chainHead;
  });
  assert.equal(legacy.report.verdict, 'unverified');
  assert.equal(legacy.report.legacyEvents, 3);

  const absent = check((ledger) => void delete (ledger as Ledger).audit);
  assert.equal(absent.status, 1);
  assert.equal(absent.report.verdict, 'unverified');
  assert.deepEqual(absent.report.gaps, ['legacy']);
});

test('verify-audit refuses what it cannot read as a ledger without quoting the file', () => {
  const file = join(dir, 'invalid.json');
  const contents = [
    'private-text {',
    '[]',
    '{"audit":{}}',
    JSON.stringify({ version: LEDGER_VERSION + 1, jobs: [] }),
    JSON.stringify({ version: 'private-text', jobs: [] }),
  ];
  for (const content of contents) {
    writeFileSync(file, content);
    const result = run(file);
    assert.equal(result.status, 2, content);
    assert.equal(result.stdout, '', content);
    assert.doesNotMatch(result.stderr, /private-text/);
  }
  assert.equal(run(dir).status, 2);
  assert.equal(run(join(dir, 'absent.json')).status, 2);
  assert.match(run().stderr, /^Usage:/);
});
