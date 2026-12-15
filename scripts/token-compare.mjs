#!/usr/bin/env node
// Compares the tokens per run of two date ranges, from a saved /status.json or from the ledger file.
// Usage: node scripts/token-compare.mjs <file> --before YYYY-MM-DD..YYYY-MM-DD --after YYYY-MM-DD..YYYY-MM-DD
import { readFile as readFileFromDisk } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const DAY_MS = 86_400_000;
const RANGE = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/;
// The counters that make up a run's tokens here; cache counters are left out, as the status page does for a run's spend.
const SPENT_FIELDS = ['prompt', 'completion', 'reasoning'];

// A usage error is reported in one line and exits with code 2, so a script run in a pipeline can tell it from a crash.
export class UsageError extends Error {}

// Two UTC dates, both days inclusive; returns the half-open interval [from, to) in epoch milliseconds.
export function parseRange(text) {
  const match = RANGE.exec(text ?? '');
  if (!match) throw new UsageError(`a range is two dates YYYY-MM-DD..YYYY-MM-DD, got "${text}"`);
  const from = Date.parse(`${match[1]}T00:00:00Z`);
  const to = Date.parse(`${match[2]}T00:00:00Z`);
  if (
    !Number.isFinite(from) ||
    !Number.isFinite(to) ||
    new Date(from).toISOString().slice(0, 10) !== match[1] ||
    new Date(to).toISOString().slice(0, 10) !== match[2]
  )
    throw new UsageError(`"${text}" is not a pair of real dates`);
  if (to < from) throw new UsageError(`"${text}" ends before it starts`);
  return { from, to: to + DAY_MS };
}

// The tokens of a run: the sum of its spent counters, a missing one counts as 0. A run with no such counter is left out, as is one without tokens.
export function spentTokens(tokens) {
  if (!tokens || typeof tokens !== 'object') return null;
  const reported = SPENT_FIELDS.filter((field) => Number.isFinite(tokens[field]));
  if (!reported.length) return null;
  return SPENT_FIELDS.reduce((sum, field) => sum + (Number.isFinite(tokens[field]) ? tokens[field] : 0), 0);
}

// The runs of a saved status snapshot (issues[].runs[]) or of a ledger (jobs[], label as the kind); the file is told apart by its top-level key.
export function runsOf(data) {
  if (Array.isArray(data?.issues)) {
    return data.issues.flatMap((issue) =>
      (Array.isArray(issue?.runs) ? issue.runs : []).map((run) => ({
        kind: run?.kind,
        started: run?.started,
        tokens: run?.tokens,
      })),
    );
  }
  if (Array.isArray(data?.jobs)) {
    return data.jobs.map((job) => ({ kind: job?.label, started: job?.started, tokens: job?.tokens }));
  }
  throw new UsageError('the file is neither a saved /status.json (issues) nor a ledger (jobs)');
}

// A start is an ISO string in a status file and epoch milliseconds in a ledger; anything else is no start.
function startedMs(value) {
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

// Keeps the runs that have a start and tokens and fall in the range, as { kind, tokens }.
export function runsInRange(runs, range) {
  const kept = [];
  for (const run of runs) {
    const started = startedMs(run.started);
    const tokens = spentTokens(run.tokens);
    if (started === null || tokens === null || typeof run.kind !== 'string') continue;
    if (started >= range.from && started < range.to) kept.push({ kind: run.kind, tokens });
  }
  return kept;
}

// n, the median (mean of the two middle values for an even n) and the nearest-rank p75, all rounded to whole numbers.
export function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return { n: 0, median: null, p75: null };
  const middle = Math.floor(n / 2);
  const median = n % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return { n, median: Math.round(median), p75: Math.round(sorted[Math.ceil(0.75 * n) - 1]) };
}

const shown = (value) => (value === null ? '-' : String(value));

// One line per kind and range, kinds in alphabetical order, the before line first; a kind without runs in a range shows n=0.
export function compareLines(runs, before, after) {
  const kinds = [...new Set([...before, ...after].map((run) => run.kind))].sort();
  const lines = [];
  for (const kind of kinds) {
    for (const [label, rows] of [
      ['before', before],
      ['after', after],
    ]) {
      const stats = summarize(rows.filter((run) => run.kind === kind).map((run) => run.tokens));
      lines.push(`${kind} ${label} n=${stats.n} median=${shown(stats.median)} p75=${shown(stats.p75)}`);
    }
  }
  return lines;
}

// Parses the arguments, reads the file through the given reader and prints the comparison; returns the exit code.
export async function main(argv, io = { readFile: readFileFromDisk, stdout: process.stdout, stderr: process.stderr }) {
  try {
    const [file, ...rest] = argv;
    if (!file || file.startsWith('--'))
      throw new UsageError('usage: token-compare.mjs <file> --before RANGE --after RANGE');
    const flags = new Map();
    for (let i = 0; i < rest.length; i += 2) {
      const name = rest[i];
      if (!['--before', '--after'].includes(name) || rest[i + 1] === undefined)
        throw new UsageError(`unknown or incomplete argument "${name}"`);
      flags.set(name, rest[i + 1]);
    }
    if (!flags.has('--before') || !flags.has('--after')) throw new UsageError('--before and --after are both required');
    const before = parseRange(flags.get('--before'));
    const after = parseRange(flags.get('--after'));
    let text;
    try {
      text = await io.readFile(file, 'utf8');
    } catch {
      throw new UsageError(`cannot read ${file}`);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new UsageError(`${file} is not valid JSON`);
    }
    const runs = runsOf(data);
    const lines = compareLines(runs, runsInRange(runs, before), runsInRange(runs, after));
    io.stdout.write(lines.length ? lines.join('\n') + '\n' : '');
    return 0;
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.stderr.write(`token-compare: ${error.message}\n`);
    return 2;
  }
}

// Runs only as a script, so importing the functions reads neither the clock nor a file.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
