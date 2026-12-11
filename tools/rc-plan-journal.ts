import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { decodeRcPlan, RC_JOURNAL_VERSION, type RcPlan } from '../src/release/plan-decoder.ts';
import { checkJournal, journalEntryPath, openJournalDirectory, readJournalEntry } from './rc-plan-journal-reader.ts';

const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;
const errno = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

// One final name per repo and tag. An exclusive durable link cannot overwrite another process's committed plan.
function record(directory: string, directoryFd: number, entry: string, plan: RcPlan) {
  const temp = join(directory, '.' + randomUUID() + '.tmp');
  let created = false;
  try {
    const fd = openSync(temp, 'wx', 0o600);
    created = true;
    try {
      writeFileSync(fd, JSON.stringify({ version: RC_JOURNAL_VERSION, ...plan }) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, entry);
    } catch (error) {
      if (errno(error) !== 'EEXIST') throw error;
      const result = readJournalEntry(entry, plan);
      if (result.status === 'already_recorded') fsyncSync(directoryFd);
      return result.status === 'not_recorded' ? blocked('unreadable_journal_entry') : result;
    }
    fsyncSync(directoryFd);
    return { status: 'recorded' } as const;
  } catch {
    // When the link exists but syncing failed, a retry verifies the same entry rather than replacing it.
    return blocked('journal_write_failed');
  } finally {
    if (created) {
      try {
        unlinkSync(temp);
      } catch {
        // Temporary files are never considered committed entries.
      }
    }
  }
}

function run() {
  const [command, directory, ...extra] = process.argv.slice(2);
  if ((command !== 'check' && command !== 'record') || !directory || extra.length) return blocked('invalid_arguments');
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return blocked('invalid_plan');
  }
  const decoded = decodeRcPlan(input);
  if (!decoded.ok) return blocked('invalid_plan');
  const plan = decoded.value;
  if (command === 'check') return checkJournal(directory, plan);
  let directoryFd: number;
  try {
    directoryFd = openJournalDirectory(directory);
  } catch {
    return blocked('journal_unavailable');
  }
  try {
    return record(directory, directoryFd, journalEntryPath(directory, plan), plan);
  } finally {
    closeSync(directoryFd);
  }
}

const result = run();
process.stdout.write(JSON.stringify(result) + '\n');
if (result.status === 'blocked') process.exitCode = 1;
