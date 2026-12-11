import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeRcJournalEntry, type RcPlan } from '../src/release/plan-decoder.ts';

const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;
const errno = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

export function journalEntryPath(directory: string, plan: Pick<RcPlan, 'repository' | 'tag'>): string {
  const slot = createHash('sha256')
    .update(JSON.stringify([plan.repository.toLowerCase(), plan.tag]))
    .digest('hex');
  return join(directory, slot + '.json');
}

export function openJournalDirectory(directory: string): number {
  return openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

export function readJournalEntry(path: string, plan: RcPlan) {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return errno(error) === 'ENOENT' ? ({ status: 'not_recorded' } as const) : blocked('unreadable_journal_entry');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) return blocked('invalid_journal_entry');
    const decoded = decodeRcJournalEntry(JSON.parse(readFileSync(fd, 'utf8')));
    if (!decoded.ok) return blocked('invalid_journal_entry');
    const previous = decoded.value;
    if (previous.repository !== plan.repository.toLowerCase() || previous.tag !== plan.tag)
      return blocked('invalid_journal_entry');
    return previous.sourceSha === plan.sourceSha && previous.artifactDigest === plan.artifactDigest
      ? ({ status: 'already_recorded' } as const)
      : blocked('tag_conflict');
  } catch {
    return blocked('invalid_journal_entry');
  } finally {
    closeSync(fd);
  }
}

// A missing entry cannot prove this operator's journal covers all earlier release plans.
export function checkJournal(directory: string, plan: RcPlan) {
  let directoryFd: number;
  try {
    directoryFd = openJournalDirectory(directory);
  } catch {
    return blocked('journal_unavailable');
  }
  try {
    return readJournalEntry(journalEntryPath(directory, plan), plan);
  } finally {
    closeSync(directoryFd);
  }
}
