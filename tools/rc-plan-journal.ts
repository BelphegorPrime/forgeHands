import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { decodeRcJournalEntry, decodeRcPlan, RC_JOURNAL_VERSION, type RcPlan } from '../src/release/plan-decoder.ts';

const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;
const errno = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

function check(path: string, plan: RcPlan) {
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
    if (previous.repository !== plan.repository || previous.tag !== plan.tag) return blocked('invalid_journal_entry');
    return previous.sourceSha === plan.sourceSha && previous.artifactDigest === plan.artifactDigest
      ? ({ status: 'already_recorded' } as const)
      : blocked('tag_conflict');
  } catch {
    return blocked('invalid_journal_entry');
  } finally {
    closeSync(fd);
  }
}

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
      const result = check(entry, plan);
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
  let directoryFd: number;
  try {
    directoryFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch {
    return blocked('journal_unavailable');
  }
  try {
    const slot = createHash('sha256')
      .update(JSON.stringify([plan.repository, plan.tag]))
      .digest('hex');
    const entry = join(directory, slot + '.json');
    return command === 'check' ? check(entry, plan) : record(directory, directoryFd, entry, plan);
  } finally {
    closeSync(directoryFd);
  }
}

const result = run();
process.stdout.write(JSON.stringify(result) + '\n');
if (result.status === 'blocked') process.exitCode = 1;
