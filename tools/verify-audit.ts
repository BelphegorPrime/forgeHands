import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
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

function verify(audit: unknown) {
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
  };
}

function main(args: string[]): number {
  if (args.length !== 1) {
    process.stderr.write('Usage: node tools/verify-audit.ts JOBS_FILE\n');
    return 2;
  }
  let audit: unknown;
  try {
    audit = readLedger(args[0]).audit;
  } catch {
    // The parser's own message can quote the file, so it is not printed.
    process.stderr.write(
      `Cannot check this file: expected a readable ForgeHands ledger (jobs.json) of version ${LEDGER_VERSION} or older.\n`,
    );
    return 2;
  }
  const report = verify(audit);
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  return report.verdict === 'verified' ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));
