import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  type AuditCheckpoint,
  CHECKPOINT_DIRECTORY,
  compareCheckpoints,
  parseCheckpoint,
} from '../src/store/audit-checkpoint.ts';
import { AuditLedger, type AuditVerdict, verifyAuditChain } from '../src/store/audit-ledger.ts';
import { LEDGER_VERSION } from '../src/store/job-store.ts';
import { isRecord } from '../src/utils/records.ts';

// Non-blocking, so a named pipe is refused instead of hanging the command.
function readLedger(path: string): Record<string, unknown> {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  let content: unknown;
  try {
    if (!fstatSync(fd).isFile()) throw new Error('not a regular file');
    content = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd)));
  } finally {
    closeSync(fd);
  }
  // Without a job list it is some other JSON file, and "no audit section" would be a misleading answer.
  if (!isRecord(content) || !Array.isArray(content.jobs)) throw new Error('not a ledger');
  const version = content.version ?? 2;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1 || version > LEDGER_VERSION)
    throw new Error('unsupported ledger version');
  return content;
}

interface Anchors {
  checkpoints: AuditCheckpoint[];
  /** Files that are no checkpoint, and files a later commit changed or removed. A correct history only adds checkpoints. */
  invalid: string[];
  rewritten: string[];
}

// Replacement refs could show another history than the one that was cloned.
function git(clone: string, args: string[], input?: string): Buffer {
  const result = spawnSync('git', ['--no-replace-objects', '-C', clone, ...args], {
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  if (result.status !== 0) throw new Error('git failed');
  return result.stdout;
}

const fields = (output: Buffer): string[] => output.toString('utf8').split('\0').filter(Boolean);

/** Reads the committed history, not the working tree: the account that writes the anchors could change one in a new commit. */
function readAnchors(clone: string): Anchors {
  if (git(clone, ['rev-parse', '--is-shallow-repository']).toString().trim() !== 'false')
    throw new Error('a shallow clone hides the history');
  const head = git(clone, ['rev-parse', '--verify', 'HEAD^{commit}']).toString().trim();
  const rewritten = new Set<string>();
  // `-m` compares a merge with each parent, so a change made in the merge itself shows as well.
  const changes = fields(
    git(clone, [
      ...['-c', 'log.showRoot=true', 'log', '-m', '--full-history', '--no-renames', '--name-status', '-z', '--format='],
      ...[head, '--', ':(top)' + CHECKPOINT_DIRECTORY],
    ]),
  );
  for (let index = 0; index + 1 < changes.length; index += 2)
    if (changes[index].trim() !== 'A') rewritten.add(changes[index + 1]);

  const files = fields(git(clone, ['ls-tree', '-r', '-z', '--full-tree', head, '--', CHECKPOINT_DIRECTORY])).map(
    (row) => {
      const tab = row.indexOf('\t');
      return { object: row.slice(0, tab).split(' ')[2], path: row.slice(tab + 1) };
    },
  );
  const contents = git(clone, ['cat-file', '--batch'], files.map(({ object }) => object + '\n').join(''));
  const anchors: Anchors = { checkpoints: [], invalid: [], rewritten: [...rewritten].sort() };
  let offset = 0;
  for (const { path } of files) {
    // Each answer is `<object> <type> <size>`, the content, and a line break.
    const start = contents.indexOf(10, offset) + 1;
    const size = Number(contents.toString('utf8', offset, start - 1).split(' ')[2]);
    if (start === 0 || !Number.isSafeInteger(size)) throw new Error('unexpected answer from git');
    const checkpoint = parseCheckpoint(path, contents.toString('utf8', start, start + size));
    if (checkpoint) anchors.checkpoints.push(checkpoint);
    else anchors.invalid.push(path);
    offset = start + size + 1;
  }
  return anchors;
}

const LISTED = 100;

function verify(audit: unknown, anchors: Anchors | null) {
  // Retention counts from the time given here. Time zero keeps every record, so an old backup is checked in full.
  const ledger = new AuditLedger();
  ledger.load(audit, 0);
  const snapshot = ledger.snapshot();
  const { verdict: chainVerdict, chainedEvents, legacyEvents, problems } = verifyAuditChain(snapshot);

  const raw = isRecord(audit) ? audit : {};
  const notes: string[] = [];
  let verdict: AuditVerdict = chainVerdict;
  // The loader fills in a missing head from the newest record, which would hide a truncated tail. ForgeHands always writes the head.
  if (chainedEvents > 0 && raw.chainHead === undefined) {
    verdict = 'broken';
    notes.push('head_missing');
  }
  const uncheckedEvents = Array.isArray(raw.events) ? raw.events.length - snapshot.events.length : 0;
  if (uncheckedEvents > 0) notes.push('records_not_checked');
  // An empty timeline has no failed check, but it proves nothing either.
  if (chainedEvents === 0) notes.push('no_chained_records');
  if (verdict === 'verified' && notes.length > 0) verdict = 'unverified';

  const compared = anchors && compareCheckpoints(snapshot, anchors.checkpoints);
  if (anchors && compared) {
    if (anchors.invalid.length > 0) notes.push('anchor_invalid');
    if (anchors.rewritten.length > 0) notes.push('anchor_rewritten');
    if (anchors.invalid.length + anchors.rewritten.length + compared.problems.length > 0) verdict = 'broken';
    else if (compared.anchoredThrough === null) {
      // Nothing outside the ledger confirms any record here, which is what the caller asked about.
      notes.push('unanchored');
      if (verdict === 'verified') verdict = 'unverified';
    }
  }

  return {
    verdict,
    chainedEvents,
    legacyEvents,
    uncheckedEvents,
    problems,
    notes,
    gaps: [...new Set(snapshot.gaps.map((gap) => gap.kind))],
    firstSequence: snapshot.events.at(0)?.sequence ?? null,
    lastSequence: snapshot.events.at(-1)?.sequence ?? null,
    chainHead: snapshot.chainHead ?? null,
    ...(anchors && compared
      ? {
          anchors: {
            ...compared,
            problems: compared.problems.slice(0, LISTED),
            invalid: anchors.invalid.slice(0, LISTED),
            rewritten: anchors.rewritten.slice(0, LISTED),
          },
        }
      : {}),
  };
}

function readArgs(args: string[]): { file: string; anchors?: string } | null {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { anchors: { type: 'string' } },
    });
    if (positionals.length !== 1 || values.anchors === '') return null;
    return { file: positionals[0], anchors: values.anchors };
  } catch {
    return null;
  }
}

function main(args: string[]): number {
  const options = readArgs(args);
  if (!options) {
    process.stderr.write('Usage: node tools/verify-audit.ts JOBS_FILE [--anchors CLONE]\n');
    return 2;
  }
  let audit: unknown;
  try {
    audit = readLedger(options.file).audit;
  } catch {
    // The parser's own message can quote the file, so it is not printed.
    process.stderr.write(
      `Cannot check this file: expected a readable ForgeHands ledger (jobs.json) of version ${LEDGER_VERSION} or older.\n`,
    );
    return 2;
  }
  let anchors: Anchors | null = null;
  try {
    if (options.anchors !== undefined) anchors = readAnchors(options.anchors);
  } catch {
    process.stderr.write(
      'Cannot read the anchors: expected a full (not shallow) git clone of the anchor repository.\n',
    );
    return 2;
  }
  const report = verify(audit, anchors);
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  return report.verdict === 'verified' ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));
