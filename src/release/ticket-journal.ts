import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The state of one ticket release, kept until a restart: "tagged" once the tag exists, "released" once the release is read back.
 * With an artifact check the release waits in "awaiting_artifact" and ends in one of the artifact or deployment states below.
 * It lives in its own private directory, like the held intents, because the job ledger holds worker jobs only.
 */
export type TicketState =
  | 'tagged'
  | 'released'
  | 'awaiting_artifact'
  | 'artifact_verified'
  | 'artifact_timeout'
  | 'artifact_mismatch'
  | 'deployment_proposed'
  | 'deployment_blocked';

/** States of a release whose tag and release are on the forge: a replayed delivery changes nothing in any of them. */
export const releasedStates: ReadonlySet<TicketState> = new Set<TicketState>([
  'released',
  'awaiting_artifact',
  'artifact_verified',
  'artifact_timeout',
  'artifact_mismatch',
  'deployment_proposed',
  'deployment_blocked',
]);

export interface TicketRecord {
  state: TicketState;
  repository: string;
  tag: string;
  commitSha: string;
  updatedAt: number;
  /** The version of the release (no leading v), kept with the wait so that a restart needs no other read. */
  version?: string;
  /** The release pull request the feedback and the deployment link go to. */
  pullRequest?: number;
  /** Epoch milliseconds after which a missing artifact is a timeout (awaiting_artifact only). */
  deadline?: number;
  /** Why the state was reached, one fixed word (artifact_timeout, deployment_blocked, ...). Never forge text. */
  reason?: string;
  /** The deployment pull request, once it is opened or found. */
  deployment?: { repository: string; pullRequest: number };
  /** The closing issue of the release pull request, when there is one: where the end-to-end result is commented. */
  ticket?: number;
  /**
   * The end-to-end result of this release (ForgeHands' own releases only). `sending` is written before the comment or hand-over; a restart
   * reads the comments back for the marker before it sends again, and `sent` ends it.
   */
  endToEnd?: { result: 'green' | 'red'; state: 'sending' | 'sent' };
}

const states: ReadonlySet<string> = new Set<string>(['tagged', ...releasedStates]);

const maxRecordBytes = 4096;

// A record is what this module wrote: a known state, the release it names, and only the optional fields of this version.
function parseRecord(text: string): TicketRecord {
  const row = JSON.parse(text) as TicketRecord;
  if (
    typeof row !== 'object' ||
    row === null ||
    !states.has(row.state) ||
    typeof row.repository !== 'string' ||
    typeof row.tag !== 'string' ||
    typeof row.commitSha !== 'string' ||
    (row.deadline !== undefined && !Number.isSafeInteger(row.deadline)) ||
    (row.pullRequest !== undefined && !Number.isSafeInteger(row.pullRequest)) ||
    (row.ticket !== undefined && !Number.isSafeInteger(row.ticket)) ||
    (row.endToEnd !== undefined &&
      (typeof row.endToEnd !== 'object' ||
        !['green', 'red'].includes(row.endToEnd.result) ||
        !['sending', 'sent'].includes(row.endToEnd.state)))
  )
    throw new Error('ticket record is not valid');
  return row;
}

export class TicketJournal {
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  private slot(instance: string, repository: string, tag: string, commitSha: string): string {
    const key = createHash('sha256').update([instance, repository, tag, commitSha].join('\n')).digest('hex');
    return join(this.directory, key + '.json');
  }

  /** The record for one release, or null. Throws when the directory is missing, not private or the record is unreadable: the caller blocks. */
  async read(instance: string, repository: string, tag: string, commitSha: string): Promise<TicketRecord | null> {
    await this.checkDirectory();
    const file = this.slot(instance, repository, tag, commitSha);
    let text: string;
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size > maxRecordBytes) throw new Error('invalid ticket record');
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const row = parseRecord(text);
    if (row.repository !== repository || row.tag !== tag || row.commitSha !== commitSha)
      throw new Error('ticket record does not match its release');
    return row;
  }

  /**
   * Every record of this instance that still waits for its artifact. The directory is read completely or the call throws: a
   * record that cannot be read is not silently skipped.
   */
  async waiting(instance: string): Promise<TicketRecord[]> {
    return (await this.all(instance)).filter((row) => row.state === 'awaiting_artifact');
  }

  /** Every record of this instance, in any state. Read completely or the call throws, as `waiting`. */
  async all(instance: string): Promise<TicketRecord[]> {
    await this.checkDirectory();
    const names = await readdir(this.directory);
    const rows: TicketRecord[] = [];
    for (const name of names) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      const file = join(this.directory, name);
      const info = await stat(file);
      if (!info.isFile() || info.size > maxRecordBytes) throw new Error('invalid ticket record');
      const row = parseRecord(await readFile(file, 'utf8'));
      if (this.slot(instance, row.repository, row.tag, row.commitSha) !== file) continue;
      rows.push(row);
    }
    return rows;
  }

  /** Writes the state atomically: a temporary file is synced and renamed over the record. */
  async write(instance: string, record: Omit<TicketRecord, 'updatedAt'>): Promise<void> {
    await this.checkDirectory();
    const body = JSON.stringify({ version: 1, ...record, updatedAt: Date.now() }) + '\n';
    if (Buffer.byteLength(body) > maxRecordBytes) throw new Error('ticket record too large');
    const file = this.slot(instance, record.repository, record.tag, record.commitSha);
    const temp = join(this.directory, '.' + randomUUID() + '.tmp');
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(body);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temp, file);
    } finally {
      await unlink(temp).catch(() => undefined);
    }
    const dir = await open(this.directory, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }

  private async checkDirectory(): Promise<void> {
    const info = await stat(this.directory).catch(() => null);
    if (!info?.isDirectory()) throw new Error('ticket journal directory is missing');
    if (info.mode & 0o077) throw new Error('ticket journal directory is not private');
  }
}
