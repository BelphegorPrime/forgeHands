import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkpointPath, checkpointText } from '#src/store/audit-checkpoint.js';
import { chainHashOf } from '#src/store/audit-ledger.js';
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

// A clone of the anchor repository: every commit sets the given files, and `null` removes one.
let clones = 0;
function anchorClone(commits: Record<string, string | null>[]): { clone: string; git: (...args: string[]) => void } {
  clones += 1;
  const clone = join(dir, 'anchors-' + clones);
  mkdirSync(join(clone, 'anchors'), { recursive: true });
  const git = (...args: string[]): void => {
    const identity = ['-c', 'user.name=anchor', '-c', 'user.email=anchor@example.com', '-c', 'commit.gpgsign=false'];
    const result = spawnSync('git', ['-C', clone, ...identity, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '-q', '-b', 'main');
  for (const files of [{ 'README.md': 'Audit anchors\n' }, ...commits]) {
    for (const [path, text] of Object.entries(files)) {
      if (text === null) rmSync(join(clone, path));
      else writeFileSync(join(clone, path), text);
    }
    git('add', '-A');
    git('commit', '-q', '-m', 'anchor');
  }
  return { clone, git };
}

const links: string[] = JSON.parse(readFileSync(written, 'utf8')).audit.events.map(
  (event: { chainHash: string }) => event.chainHash,
);
const anchor = (sequence: number, chainHash = links[sequence - 1]) => ({
  [checkpointPath(sequence)]: checkpointText({ sequence, chainHash }),
});

function checkAnchored(clone: string, change: (audit: NonNullable<Ledger['audit']>) => void = () => {}) {
  const ledger = JSON.parse(readFileSync(written, 'utf8'));
  change(ledger.audit);
  const file = join(dir, 'anchored.json');
  writeFileSync(file, JSON.stringify(ledger));
  const plain = run(file);
  const result = run(file, '--anchors', clone);
  assert.notEqual(result.stdout, '', result.stderr);
  return { status: result.status, report: JSON.parse(result.stdout), plain: JSON.parse(plain.stdout) };
}

// What somebody with write access to the data directory can do: change a record and compute every later link and the head again.
function rechain(audit: NonNullable<Ledger['audit']>): void {
  let previous = audit.events[0].chainPrevious;
  for (const event of audit.events) {
    event.chainPrevious = previous;
    event.chainHash = chainHashOf(event as never);
    previous = event.chainHash;
  }
  audit.chainHead = previous as string;
}

test('verify-audit --anchors separates the anchored records from the tail nobody confirmed yet', () => {
  const { status, report } = checkAnchored(anchorClone([anchor(1), anchor(2)]).clone);
  assert.equal(status, 0);
  assert.equal(report.verdict, 'verified');
  assert.deepEqual(report.anchors, {
    problems: [],
    checked: 2,
    beforeLedger: 0,
    anchoredThrough: 2,
    unanchoredEvents: 1,
    invalid: [],
    rewritten: [],
  });
});

test('verify-audit --anchors detects a complete rewrite and a cut tail whose links were computed again', () => {
  const { clone } = anchorClone([anchor(2), anchor(3)]);
  const rewritten = checkAnchored(clone, (audit) => {
    audit.events[0].outcome = 'rejected';
    rechain(audit);
  });
  assert.equal(rewritten.plain.verdict, 'verified', 'the chain alone cannot see it');
  assert.equal(rewritten.status, 1);
  assert.equal(rewritten.report.verdict, 'broken');
  assert.deepEqual(rewritten.report.anchors.problems, [
    { code: 'anchor_mismatch', sequence: 2 },
    { code: 'anchor_mismatch', sequence: 3 },
  ]);

  const cut = checkAnchored(clone, (audit) => {
    audit.events.pop();
    (audit as { highWaterSequence?: number }).highWaterSequence = 2;
    rechain(audit);
  });
  assert.equal(cut.plain.verdict, 'verified');
  assert.equal(cut.report.verdict, 'broken');
  assert.deepEqual(cut.report.anchors.problems, [{ code: 'anchor_ahead', sequence: 3 }]);

  const removed = checkAnchored(clone, (audit) => {
    audit.events.splice(1, 1);
    rechain(audit);
  });
  assert.equal(removed.report.verdict, 'broken');
  assert.ok(removed.report.anchors.problems.some((p: { code: string }) => p.code === 'anchor_missing_record'));
});

test('verify-audit --anchors skips checkpoints of records that retention removed', () => {
  const { clone } = anchorClone([anchor(1), anchor(3)]);
  const rotated = checkAnchored(clone, (audit) => void audit.events.shift());
  assert.equal(rotated.status, 0);
  assert.equal(rotated.report.anchors.beforeLedger, 1);
  assert.equal(rotated.report.anchors.anchoredThrough, 3);
  assert.equal(rotated.report.anchors.unanchoredEvents, 0);

  const only = checkAnchored(anchorClone([anchor(1)]).clone, (audit) => void audit.events.shift());
  assert.equal(only.report.verdict, 'unverified');
  assert.deepEqual(only.report.notes, ['unanchored']);
});

test('verify-audit --anchors does not call records without a checkpoint verified', () => {
  const empty = checkAnchored(anchorClone([]).clone);
  assert.equal(empty.status, 1);
  assert.equal(empty.report.verdict, 'unverified');
  assert.deepEqual(empty.report.notes, ['unanchored']);
  assert.equal(empty.report.anchors.unanchoredEvents, 3);

  // Records from before chaining carry no link, so no checkpoint can turn them into verified history.
  const legacy = checkAnchored(anchorClone([anchor(3)]).clone, (audit) => {
    delete audit.events[0].chainPrevious;
    delete audit.events[0].chainHash;
  });
  assert.equal(legacy.report.verdict, 'unverified');
  assert.equal(legacy.report.legacyEvents, 1);
});

test('verify-audit --anchors reads the history: a changed, removed or replaced checkpoint is broken', () => {
  const path = checkpointPath(2);
  const other = anchor(2, 'b'.repeat(64));
  const histories: Record<string, Record<string, string | null>[]> = {
    changed: [other, anchor(2)],
    removed: [anchor(2), { [path]: null }, anchor(3)],
    replaced: [other, { [path]: null }, anchor(2)],
  };
  for (const [name, commits] of Object.entries(histories)) {
    const { status, report } = checkAnchored(anchorClone(commits).clone);
    assert.equal(status, 1, name);
    assert.equal(report.verdict, 'broken', name);
    assert.deepEqual(report.notes, ['anchor_rewritten'], name);
    assert.deepEqual(report.anchors.rewritten, [path], name);
  }

  // The checkpoint is dropped inside a merge commit, where a plain log shows no change.
  const merged = anchorClone([anchor(2)]);
  merged.git('checkout', '-q', '-b', 'side', 'HEAD~1');
  writeFileSync(join(merged.clone, 'note.txt'), 'x');
  merged.git('add', '-A');
  merged.git('commit', '-q', '-m', 'side');
  merged.git('checkout', '-q', 'main');
  merged.git('merge', '-q', '--no-commit', '--no-ff', 'side');
  merged.git('rm', '-q', path);
  merged.git('commit', '-q', '-m', 'merge');
  assert.deepEqual(checkAnchored(merged.clone).report.anchors.rewritten, [path]);

  const invalid = checkAnchored(anchorClone([anchor(2), { 'anchors/note.txt': 'x' }]).clone);
  assert.equal(invalid.report.verdict, 'broken');
  assert.deepEqual(invalid.report.anchors.invalid, ['anchors/note.txt']);
});

test('verify-audit --anchors ignores uncommitted files and refuses what is not a full clone', () => {
  const { clone } = anchorClone([anchor(2), anchor(3)]);
  writeFileSync(join(clone, checkpointPath(3)), 'changed in the working tree only');
  assert.equal(checkAnchored(clone).report.verdict, 'verified');

  const shallow = join(dir, 'shallow');
  const cloned = spawnSync('git', ['clone', '-q', '--depth', '1', 'file://' + clone, shallow], { encoding: 'utf8' });
  assert.equal(cloned.status, 0, cloned.stderr);
  for (const target of [shallow, join(dir, 'absent'), dir]) {
    const result = run(written, '--anchors', target);
    assert.equal(result.status, 2, target);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^Cannot read the anchors/);
  }
  for (const args of [
    [written, '--anchors'],
    [written, written],
    ['--other', written],
  ])
    assert.match(run(...args).stderr, /^Usage:/);
});
