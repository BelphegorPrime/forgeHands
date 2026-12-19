import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { JobLedger } from '../store/job-store.ts';
import { isTicketRecord, type TicketRecord } from '../store/release-tickets.ts';

export { releasedStates, type TicketRecord, type TicketState } from '../store/release-tickets.ts';

const maxRecordBytes = 4096;

/**
 * The state of the ticket releases. It lives in the job ledger (meta.release_tickets), because a restart must continue
 * from it and the ledger is the state that survives one. A release ticket written by an older version in the
 * `.release-tickets` directory is imported once, on first use, and the directory is not written again.
 */
export class TicketJournal {
  // Only the two members the journal uses: the ledger's meta and its commit.
  private readonly jobs: Pick<JobLedger, 'meta' | 'commitMeta'>;
  private readonly legacyDirectory: string | undefined;
  private imported: Promise<void> | null = null;

  constructor(jobs: Pick<JobLedger, 'meta' | 'commitMeta'>, legacyDirectory?: string) {
    this.jobs = jobs;
    this.legacyDirectory = legacyDirectory;
  }

  /** The ledger key of one release: a hash of the instance, repository, tag and merge commit, so the same tag on two instances never collides. */
  private key(instance: string, repository: string, tag: string, commitSha: string): string {
    return createHash('sha256').update([instance, repository, tag, commitSha].join('\n')).digest('hex');
  }

  /** The record for one release, or null. Throws when the ledger or an old record cannot be read: the caller blocks. */
  async read(instance: string, repository: string, tag: string, commitSha: string): Promise<TicketRecord | null> {
    await this.ready();
    const row = this.jobs.meta.release_tickets?.[this.key(instance, repository, tag, commitSha)];
    if (row === undefined) return null;
    if (row.repository !== repository || row.tag !== tag || row.commitSha !== commitSha)
      throw new Error('ticket record does not match its release');
    return structuredClone(row);
  }

  /** Every record of this instance that still waits for its artifact. */
  async waiting(instance: string): Promise<TicketRecord[]> {
    await this.ready();
    const rows: TicketRecord[] = [];
    for (const [key, row] of Object.entries(this.jobs.meta.release_tickets ?? {})) {
      if (row.state !== 'awaiting_artifact') continue;
      if (this.key(instance, row.repository, row.tag, row.commitSha) !== key) continue;
      rows.push(structuredClone(row));
    }
    return rows;
  }

  /**
   * Every deployment proposal of this instance whose rollout is not yet a success or failure. A legacy entry without its artifact
   * identity is left out: its observation would not be bound to a verified artifact.
   */
  async deploymentProposals(instance: string): Promise<TicketRecord[]> {
    await this.ready();
    const rows: TicketRecord[] = [];
    for (const [key, row] of Object.entries(this.jobs.meta.release_tickets ?? {})) {
      if (row.state !== 'deployment_proposed' || row.deployment?.artifactIdentity === undefined) continue;
      const observed = row.deployment.observation?.state;
      if (observed === 'deployment_succeeded' || observed === 'deployment_failed') continue;
      if (this.key(instance, row.repository, row.tag, row.commitSha) !== key) continue;
      rows.push(structuredClone(row));
    }
    return rows;
  }

  /** Writes the state through the ledger: the change is on disk when the call resolves, and a failed write is rolled back by the ledger. */
  async write(instance: string, record: Omit<TicketRecord, 'updatedAt'>): Promise<void> {
    await this.ready();
    const now = Date.now();
    const row: TicketRecord = { ...record, updatedAt: now };
    if (Buffer.byteLength(JSON.stringify(row)) > maxRecordBytes) throw new Error('ticket record too large');
    const key = this.key(instance, record.repository, record.tag, record.commitSha);
    await this.jobs.commitMeta('release_tickets', (draft) => ({ ...draft, [key]: row }), now);
  }

  // The import runs once per process and is retried after a failure, so a release never writes over state it has not read.
  private ready(): Promise<void> {
    this.imported ??= this.importLegacy().catch((error: unknown) => {
      this.imported = null;
      throw error;
    });
    return this.imported;
  }

  private async importLegacy(): Promise<void> {
    if (this.jobs.meta.release_tickets_imported !== undefined) return;
    const rows = this.legacyDirectory ? await readLegacy(this.legacyDirectory) : new Map<string, TicketRecord>();
    const now = Date.now();
    if (rows.size > 0) {
      await this.jobs.commitMeta('release_tickets', (draft) => ({ ...draft, ...Object.fromEntries(rows) }), now);
    }
    await this.jobs.commitMeta('release_tickets_imported', () => now, now);
  }
}

// The old records are named by their key. A missing directory has nothing to import; an unreadable record throws, so the release is blocked
// instead of silently losing the state of a release that is waiting for its artifact.
async function readLegacy(directory: string): Promise<Map<string, TicketRecord>> {
  const rows = new Map<string, TicketRecord>();
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (names === null) return rows;
  for (const name of names) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    const file = join(directory, name);
    const info = await stat(file);
    if (!info.isFile() || info.size > maxRecordBytes) throw new Error('invalid ticket record');
    const row: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!isTicketRecord(row)) throw new Error('ticket record is not valid');
    rows.set(name.slice(0, -'.json'.length), row);
  }
  return rows;
}
