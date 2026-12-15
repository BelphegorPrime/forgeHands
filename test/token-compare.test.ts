import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const script = new URL('../scripts/token-compare.mjs', import.meta.url).pathname;
let dir = '';

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'token-compare-'));
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

// Two ranges of the same kinds: before has three worker runs (200, 300, 400 billable tokens), one
// worker run without tokens, one run without a start and one far outside both ranges; after has two
// worker runs (100 and 500), a planner run and no review run; a review run exists only before.
const statusFixture = {
  issues: [
    {
      issue: 'owner/repo#1',
      runs: [
        { kind: 'worker', started: '2026-12-02T10:00:00Z', tokens: { prompt: 100, completion: 100, cache_read: 999 } },
        { kind: 'worker', started: '2026-12-05T10:00:00Z', tokens: { prompt: 200, completion: 100, reasoning: 0 } },
        { kind: 'worker', started: '2026-12-07T10:00:00Z', tokens: { prompt: 300, completion: 100 } },
        { kind: 'worker', started: '2026-12-08T10:00:00Z' },
        { kind: 'worker', tokens: { prompt: 5000, completion: 0 } },
        { kind: 'worker', started: '2026-11-30T23:59:59Z', tokens: { prompt: 9999, completion: 0 } },
        { kind: 'review', started: '2026-12-09T10:00:00Z', tokens: { prompt: 40, completion: 10 } },
        { kind: 'worker', started: '2026-12-11T00:00:00Z', tokens: { prompt: 100, completion: 0 } },
        { kind: 'worker', started: '2026-12-20T23:59:59Z', tokens: { prompt: 500, completion: 0, reasoning: 0 } },
        { kind: 'planner', started: '2026-12-12T10:00:00Z', tokens: { prompt: 30, completion: 10 } },
      ],
    },
  ],
};

// The same shape as a ledger: label stands for the kind, started is epoch milliseconds.
const ledgerFixture = {
  version: 6,
  jobs: [
    { label: 'ai:ready', started: Date.UTC(2026, 11, 2, 10), tokens: { prompt: 100, completion: 100 } },
    { label: 'ai:ready', started: Date.UTC(2026, 11, 5, 10), tokens: { prompt: 200, completion: 100, reasoning: 0 } },
    { label: 'ai:ready', started: Date.UTC(2026, 11, 7, 10), tokens: { prompt: 300, completion: 100 } },
    { label: 'ai:ready', started: Date.UTC(2026, 11, 8, 10) },
    { label: 'ai:ready', started: Date.UTC(2026, 11, 13, 10), tokens: { prompt: 100, completion: 0 } },
    { label: 'ai:ready', started: Date.UTC(2026, 11, 20, 23, 59, 59), tokens: { prompt: 500, completion: 0 } },
  ],
};

const expectedLines = [
  'planner before n=0 median=- p75=-',
  'planner after n=1 median=40 p75=40',
  'review before n=1 median=50 p75=50',
  'review after n=0 median=- p75=-',
  'worker before n=3 median=300 p75=400',
  'worker after n=2 median=300 p75=500',
];

async function run(args: string[]) {
  try {
    const { stdout, stderr } = await exec(process.execPath, [script, ...args]);
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code: number; stdout: string; stderr: string };
    return { code: failed.code, stdout: failed.stdout, stderr: failed.stderr };
  }
}

async function fixture(name: string, value: unknown) {
  const path = join(dir, name);
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
  return path;
}

const ranges = ['--before', '2026-12-01..2026-12-10', '--after', '2026-12-11..2026-12-20'];

test('token-compare prints per kind the median and p75 of the run tokens before and after, from a saved status file', async () => {
  const path = await fixture('status.json', statusFixture);
  const result = await run([path, ...ranges]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, expectedLines.join('\n') + '\n');
});

test('token-compare reads a ledger the same way, with the job label as the kind and epoch milliseconds as the start', async () => {
  const path = await fixture('jobs.json', ledgerFixture);
  const result = await run([path, ...ranges]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    result.stdout,
    ['ai:ready before n=3 median=300 p75=400', 'ai:ready after n=2 median=300 p75=500'].join('\n') + '\n',
  );
});

test('token-compare takes the median as the mean of the two middle values for an even count', async () => {
  const path = await fixture('even.json', {
    issues: [
      {
        issue: 'o/r#2',
        runs: [
          { kind: 'worker', started: '2026-12-02T00:00:00Z', tokens: { prompt: 1, completion: 0 } },
          { kind: 'worker', started: '2026-12-03T00:00:00Z', tokens: { prompt: 2, completion: 0 } },
          { kind: 'worker', started: '2026-12-04T00:00:00Z', tokens: { prompt: 4, completion: 0 } },
          { kind: 'worker', started: '2026-12-05T00:00:00Z', tokens: { prompt: 7, completion: 0 } },
        ],
      },
    ],
  });
  const result = await run([path, '--before', '2026-12-01..2026-12-10', '--after', '2026-12-11..2026-12-20']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'worker before n=4 median=3 p75=4\nworker after n=0 median=- p75=-\n');
});

test('token-compare exits with code 2 and one line on stderr for a bad range', async () => {
  const path = await fixture('status-range.json', statusFixture);
  const result = await run([path, '--before', '2026-13-01..2026-12-10', '--after', '2026-12-11..2026-12-20']);
  assert.equal(result.code, 2);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trim().split('\n').length, 1);
});

test('token-compare exits with code 2 when --before or --after is missing', async () => {
  const path = await fixture('status-flags.json', statusFixture);
  const missingAfter = await run([path, '--before', '2026-12-01..2026-12-10']);
  assert.equal(missingAfter.code, 2);
  assert.equal(missingAfter.stderr.trim().split('\n').length, 1);
  const missingBefore = await run([path, '--after', '2026-12-11..2026-12-20']);
  assert.equal(missingBefore.code, 2);
});

test('token-compare exits with code 2 for a missing file and for invalid JSON', async () => {
  const missing = await run([join(dir, 'absent.json'), ...ranges]);
  assert.equal(missing.code, 2);
  assert.equal(missing.stderr.trim().split('\n').length, 1);
  const broken = await fixture('broken.json', '{ not json');
  const invalid = await run([broken, ...ranges]);
  assert.equal(invalid.code, 2);
  assert.equal(invalid.stderr.trim().split('\n').length, 1);
});

test('token-compare rejects an impossible last calendar day rather than normalizing it', async () => {
  await assert.rejects(
    exec(process.execPath, [
      script,
      join(dir, 'status.json'),
      '--before',
      '2026-02-01..2026-02-30',
      '--after',
      '2026-03-01..2026-03-10',
    ]),
    (error: unknown) =>
      error instanceof Error && 'code' in error && error.code === 2 && /not a pair of real dates/.test(error.message),
  );
});
