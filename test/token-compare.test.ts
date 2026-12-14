import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/token-compare.mjs', import.meta.url));
let dir = '';
let statusFile = '';
let ledgerFile = '';

function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [script, ...args], (error, stdout, stderr) => {
      const code = error && typeof error.code === 'number' ? error.code : error ? 1 : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'token-compare-'));
  statusFile = join(dir, 'status.json');
  ledgerFile = join(dir, 'jobs.json');
  await writeFile(
    statusFile,
    JSON.stringify({
      issues: [
        {
          runs: [
            { kind: 'issue', started: '2026-12-01T00:00:00.000Z', tokens: { prompt: 100, completion: 0, reasoning: 0 } },
            { kind: 'issue', started: '2026-12-10T23:59:59.999Z', tokens: { prompt: 200, completion: 50, reasoning: 50 } },
            { kind: 'review', started: '2026-12-05T12:00:00.000Z', tokens: { prompt: 100, completion: 50, reasoning: 50 } },
            { kind: 'review', started: '2026-12-06T12:00:00.000Z', tokens: { prompt: 100, completion: 100 } },
            { kind: 'review', started: '2026-12-07T12:00:00.000Z', tokens: { prompt: 300, completion: 50, reasoning: 50 } },
            { kind: 'review', started: '2026-12-11T00:00:00.000Z', tokens: { prompt: 100, completion: 50, reasoning: 50 } },
            { kind: 'review', started: '2026-12-20T23:59:59.999Z', tokens: { prompt: 250, completion: 50 } },
            { kind: 'planner', started: '2026-12-15T12:00:00.000Z', tokens: { prompt: 10, completion: 20, reasoning: 30 } },
            { kind: 'review', started: '2026-12-12T12:00:00.000Z' },
            { kind: 'review', started: '2026-12-12T13:00:00.000Z', tokens: {} },
            { kind: 'review', tokens: { prompt: 999 } },
            { kind: 'ghost', started: '2026-11-30T23:59:59.999Z', tokens: { prompt: 999 } },
            { kind: 'ghost', started: '2026-12-21T00:00:00.000Z', tokens: { prompt: 999 } },
          ],
        },
      ],
    }),
  );
  await writeFile(
    ledgerFile,
    JSON.stringify({
      version: 6,
      jobs: [
        { label: 'ai:ready', started: Date.UTC(2026, 11, 2, 12), tokens: { prompt: 100, completion: 50, reasoning: 0 } },
        { label: 'ai:ready', started: Date.UTC(2026, 11, 3, 12), tokens: { prompt: 201, completion: 0, reasoning: 0 } },
        { label: 'ai:changes', started: Date.UTC(2026, 11, 4, 12), tokens: { prompt: 100, completion: 0, reasoning: 0 } },
        { label: 'ai:changes', started: Date.UTC(2026, 11, 4, 13), tokens: { prompt: 200, completion: 0, reasoning: 0 } },
        { label: 'ai:changes', started: Date.UTC(2026, 11, 4, 14), tokens: { prompt: 500, completion: 0, reasoning: 0 } },
        { label: 'ai:ready', started: Date.UTC(2026, 11, 12, 12), tokens: { prompt: 300 } },
        { label: 'ai:changes', started: Date.UTC(2026, 11, 13, 12) },
        { label: 'ai:plan', started: Date.UTC(2026, 10, 30, 23), tokens: { prompt: 999 } },
      ],
    }),
  );
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test('status file reports odd and even samples, missing kinds and skips incomplete runs', async () => {
  const result = await run([
    statusFile,
    '--before',
    '2026-12-01..2026-12-10',
    '--after',
    '2026-12-11..2026-12-20',
  ]);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.equal(
    result.stdout,
    [
      'issue before n=2 median=200 p75=300',
      'issue after n=0 median=- p75=-',
      'planner before n=0 median=- p75=-',
      'planner after n=1 median=60 p75=60',
      'review before n=3 median=200 p75=400',
      'review after n=2 median=250 p75=300',
      '',
    ].join('\n'),
  );
});

test('ledger file uses job labels as kinds and rounds medians', async () => {
  const result = await run([
    ledgerFile,
    '--before',
    '2026-12-01..2026-12-10',
    '--after',
    '2026-12-11..2026-12-20',
  ]);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.equal(
    result.stdout,
    [
      'ai:changes before n=3 median=200 p75=500',
      'ai:changes after n=0 median=- p75=-',
      'ai:ready before n=2 median=176 p75=201',
      'ai:ready after n=1 median=300 p75=300',
      '',
    ].join('\n'),
  );
});

test('a bad range exits with code 2 and one error line', async () => {
  const result = await run([
    statusFile,
    '--before',
    '2026-12-10..2026-12-01',
    '--after',
    '2026-12-11..2026-12-20',
  ]);
  assert.equal(result.code, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^bad --before range: [^\n]+\n$/);
});
