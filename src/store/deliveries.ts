import { resolveFileService } from '../runtime/file-services.ts';
import type { StateFiles } from '../runtime/files.ts';
import { decodeRecord } from '../utils/decoder.ts';

const TTL_MS = 7 * 24 * 60 * 60 * 1000;

export class DeliveryStore {
  file: string;
  records = new Map<string, number>();
  inflight = new Set<string>();
  writes: Promise<void> = Promise.resolve();

  private readonly files: StateFiles;

  constructor(file: string, files: StateFiles = resolveFileService()) {
    this.files = files;
    this.file = file;
  }
  async load(): Promise<void> {
    try {
      const rows = decodeRecord(JSON.parse(await this.files.readText(this.file)));
      if (!rows.ok) throw Error('Invalid delivery store');
      for (const [key, value] of Object.entries(rows.value)) {
        if (typeof value === 'number' && value > Date.now() - TTL_MS) this.records.set(key, value);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  has(key: string): boolean {
    const timestamp = this.records.get(key);
    if (timestamp && timestamp > Date.now() - TTL_MS) return true;
    if (timestamp) this.records.delete(key);
    return false;
  }
  acquire(key: string): 'completed' | 'inflight' | 'new' {
    if (this.has(key)) return 'completed';
    if (this.inflight.has(key)) return 'inflight';
    this.inflight.add(key);
    return 'new';
  }
  release(key: string): void {
    this.inflight.delete(key);
  }
  async mark(key: string): Promise<void> {
    this.records.set(key, Date.now());
    this.writes = this.writes
      .catch(() => {})
      .then(async () => {
        const cutoff = Date.now() - TTL_MS;
        for (const [id, value] of this.records) if (value < cutoff) this.records.delete(id);
        await this.files.writeText(this.file, JSON.stringify(Object.fromEntries(this.records)));
      });
    await this.writes;
  }
}
