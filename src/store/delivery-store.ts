import { type StateFiles, unreadableLedger } from '../runtime/files.ts';
import { isRecord } from '../utils/records.ts';

const TTL_MS = 7 * 24 * 60 * 60 * 1000;

export class DeliveryStore {
  file: string;
  records = new Map<string, number>();
  inflight = new Set<string>();
  writes: Promise<void> = Promise.resolve();

  private readonly files: StateFiles;

  constructor(file: string, files: StateFiles) {
    this.files = files;
    this.file = file;
  }
  async load(): Promise<void> {
    let text: string;
    try {
      text = await this.files.readText(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    let rows: unknown;
    try {
      rows = JSON.parse(text);
    } catch {
      throw unreadableLedger('Invalid delivery store', this.file, 'it is not valid JSON');
    }
    if (!isRecord(rows)) throw unreadableLedger('Invalid delivery store', this.file, 'it is not an object');
    for (const [key, value] of Object.entries(rows)) {
      if (typeof value === 'number' && value > Date.now() - TTL_MS) this.records.set(key, value);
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
        await this.files.writeText(this.file, JSON.stringify(Object.fromEntries(this.records)), { keepPrevious: true });
      });
    await this.writes;
  }
}
