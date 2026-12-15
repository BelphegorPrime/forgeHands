import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The state of one ticket release, kept until a restart: "tagged" once the tag exists, "released" once the release is read back.
 * It lives in its own private directory, like the held intents, because the job ledger holds worker jobs only.
 */
export type TicketState = 'tagged' | 'released';

export interface TicketRecord {
  state: TicketState;
  repository: string;
  tag: string;
  commitSha: string;
  updatedAt: number;
}

const maxRecordBytes = 4096;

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
    const row = JSON.parse(text) as TicketRecord;
    if (
      (row.state !== 'tagged' && row.state !== 'released') ||
      row.repository !== repository ||
      row.tag !== tag ||
      row.commitSha !== commitSha
    )
      throw new Error('ticket record does not match its release');
    return row;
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
