import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const DAY_MS = 24 * 60 * 60 * 1000;
const TOKEN_FIELDS = ['prompt', 'completion', 'cache_read', 'cache_write', 'reasoning'];
const SUM_FIELDS = ['prompt', 'completion', 'reasoning'];

function parseDay(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const time = Date.parse(text + 'T00:00:00.000Z');
  if (!Number.isFinite(time)) return null;
  return new Date(time).toISOString().slice(0, 10) === text ? time : null;
}

export function parseRange(value) {
  if (typeof value !== 'string') return null;
  const parts = value.split('..');
  if (parts.length !== 2) return null;
  const start = parseDay(parts[0]);
  const end = parseDay(parts[1]);
  if (start === null || end === null || start > end) return null;
  return { start, endExclusive: end + DAY_MS };
}

export function parseArgs(argv) {
  const args = { file: undefined, before: undefined, after: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--before' || arg === '--after') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error('missing value for ' + arg);
      }
      args[arg.slice(2)] = value;
      index += 1;
    } else if (arg.startsWith('--')) {
      throw new Error('unknown option: ' + arg);
    } else if (args.file === undefined) {
      args.file = arg;
    } else {
      throw new Error('unexpected argument: ' + arg);
    }
  }
  if (args.file === undefined) throw new Error('missing file argument');
  if (args.before === undefined) throw new Error('missing --before range');
  if (args.after === undefined) throw new Error('missing --after range');
  return args;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function tokenSum(tokens) {
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) return null;
  if (!TOKEN_FIELDS.some((field) => finiteNumber(tokens[field]))) return null;
  let total = 0;
  for (const field of SUM_FIELDS) {
    if (finiteNumber(tokens[field])) total += tokens[field];
  }
  return total;
}

function statusRuns(document) {
  const runs = [];
  if (!Array.isArray(document.issues)) return runs;
  for (const issue of document.issues) {
    if (!issue || typeof issue !== 'object' || !Array.isArray(issue.runs)) continue;
    for (const run of issue.runs) {
      if (!run || typeof run !== 'object') continue;
      const kind = typeof run.kind === 'string' ? run.kind : undefined;
      const started = typeof run.started === 'string' ? Date.parse(run.started) : NaN;
      const tokens = tokenSum(run.tokens);
      if (kind === undefined || !Number.isFinite(started) || tokens === null) continue;
      runs.push({ kind, started, tokens });
    }
  }
  return runs;
}

function ledgerRuns(document) {
  const runs = [];
  if (!Array.isArray(document.jobs)) return runs;
  for (const job of document.jobs) {
    if (!job || typeof job !== 'object') continue;
    const kind = typeof job.label === 'string' ? job.label : undefined;
    const started = finiteNumber(job.started) ? job.started : NaN;
    const tokens = tokenSum(job.tokens);
    if (kind === undefined || !Number.isFinite(started) || tokens === null) continue;
    runs.push({ kind, started, tokens });
  }
  return runs;
}

export function runsFromDocument(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error('expected a JSON object');
  }
  if ('issues' in document) return statusRuns(document);
  if ('jobs' in document) return ledgerRuns(document);
  throw new Error('expected a status file (issues) or a ledger (jobs)');
}

export function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function p75(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(0.75 * sorted.length);
  return sorted[rank - 1];
}

const inRange = (time, range) => time >= range.start && time < range.endExclusive;

export function compareRuns(runs, before, after) {
  const beforeRuns = runs.filter((run) => inRange(run.started, before));
  const afterRuns = runs.filter((run) => inRange(run.started, after));
  const kinds = [...new Set([...beforeRuns, ...afterRuns].map((run) => run.kind))].sort();
  const lines = [];
  for (const kind of kinds) {
    for (const [name, selected] of [
      ['before', beforeRuns],
      ['after', afterRuns],
    ]) {
      const values = selected.filter((run) => run.kind === kind).map((run) => run.tokens);
      if (values.length === 0) {
        lines.push(`${kind} ${name} n=0 median=- p75=-`);
      } else {
        lines.push(
          `${kind} ${name} n=${values.length} median=${Math.round(median(values))} p75=${Math.round(p75(values))}`,
        );
      }
    }
  }
  return lines;
}

export function main(argv) {
  try {
    const args = parseArgs(argv);
    const before = parseRange(args.before);
    if (before === null) throw new Error('bad --before range: ' + args.before);
    const after = parseRange(args.after);
    if (after === null) throw new Error('bad --after range: ' + args.after);
    let text;
    try {
      text = readFileSync(args.file, 'utf8');
    } catch {
      throw new Error('cannot read file: ' + args.file);
    }
    let document;
    try {
      document = JSON.parse(text);
    } catch {
      throw new Error('invalid JSON in ' + args.file);
    }
    const lines = compareRuns(runsFromDocument(document), before, after);
    if (lines.length > 0) process.stdout.write(lines.join('\n') + '\n');
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(message.replace(/\s+/g, ' ').trim() + '\n');
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
