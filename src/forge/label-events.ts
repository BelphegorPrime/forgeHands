import type { LabelEvent } from '../types/forge.ts';

// A label history longer than this many pages is not read at all: a decision never rests on a partial list.
export const LABEL_EVENT_MAX_PAGES = 20;

/** What one entry of a forge's answer means: a label change, nothing for the history, or a malformed entry. */
export type LabelEntry = LabelEvent | 'skip' | null;

// Reads every page of a label history, oldest first. A page that is not a list, an entry that does not parse, or a history that fills the
// page cap makes the whole read null, so the caller decides only from complete evidence.
export async function readLabelEventPages(
  fetchPage: (page: number) => Promise<unknown>,
  pageSize: number,
  parse: (entry: unknown) => LabelEntry,
): Promise<LabelEvent[] | null> {
  const events: LabelEvent[] = [];
  for (let page = 1; page <= LABEL_EVENT_MAX_PAGES; page += 1) {
    const entries = await fetchPage(page);
    if (!Array.isArray(entries)) return null;
    for (const entry of entries) {
      const parsed = parse(entry);
      if (parsed === null) return null;
      if (parsed !== 'skip') events.push(parsed);
    }
    if (entries.length < pageSize) return events.sort((a, b) => a.id - b.id);
  }
  return null;
}

/** Epoch milliseconds of a forge timestamp, or null when it does not parse. */
export function timeOf(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}
