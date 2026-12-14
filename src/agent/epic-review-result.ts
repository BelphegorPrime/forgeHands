const MARKER = 'FORGEHANDS-EPIC-RESULT v1';
const END = 'END-FORGEHANDS-EPIC-RESULT';
const DEFAULT_MAX_BYTES = 16_000;
const MAX_NOTES = 2_000;
// Control characters other than a newline make a note unsafe to keep as one advisory line.
const CONTROL = /[\u0000-\u0009\u000B-\u001F\u007F]/;
// A quoted or repeated block keeps the marker at the start of a line, possibly indented or inside a quote.
const MARKER_LINE = /(?:^|\r?\n)[ \t>]*FORGEHANDS-EPIC-RESULT v1[ \t]*(?=\r?\n|$)/;

type Fields = Record<string, unknown>;

interface Expected {
  epic: number;
  head: string;
  startedAt: number;
  maxBytes?: number;
}

export type EpicReviewResult = { ok: true; verdict: 'met' | 'not_met'; notes: string } | { ok: false; reason: string };

const fields = (value: unknown): Fields | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : undefined;

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

// SDK timestamps without an offset represent UTC, not the digest host's local time.
const timestamp = (value: unknown): number => {
  const stamp = text(value);
  return stamp ? Date.parse(/T\d\d:\d\d:\d\d(?:\.\d+)?$/.test(stamp) ? stamp + 'Z' : stamp) : NaN;
};

const messageText = (content: unknown): string | undefined => {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const value of content) {
    const part = fields(value);
    if (part?.type === 'text' && typeof part.text === 'string') parts.push(part.text);
  }
  return parts.join('\n');
};

const candidateContents = (events: unknown[], startedAt: number): unknown[] => {
  const found: unknown[] = [];
  for (const value of events) {
    const event = fields(value);
    if (event?.kind !== 'MessageEvent' || event.source !== 'agent') continue;
    const time = timestamp(event.timestamp);
    if (!Number.isFinite(time) || time < startedAt) continue;
    found.push(fields(event.llm_message)?.content);
  }
  return found;
};

export function parseEpicReviewResult(events: unknown, expected: Expected): EpicReviewResult {
  try {
    if (!Array.isArray(events)) return { ok: false, reason: 'events' };
    const startedAt = expected?.startedAt;
    if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return { ok: false, reason: 'started_at' };

    const candidates = candidateContents(events, startedAt);
    if (!candidates.length) return { ok: false, reason: 'no_candidate' };

    const body = messageText(candidates[candidates.length - 1]);
    if (body === undefined) return { ok: false, reason: 'content' };

    const maxBytes =
      typeof expected.maxBytes === 'number' && Number.isFinite(expected.maxBytes)
        ? expected.maxBytes
        : DEFAULT_MAX_BYTES;
    if (Buffer.byteLength(body) > maxBytes) return { ok: false, reason: 'too_large' };

    const lines = body.trim().split(/\r\n?|\n/);
    if (lines.length !== 3 || lines[0] !== MARKER || lines[2] !== END) return { ok: false, reason: 'block' };

    for (const content of candidates.slice(0, -1)) {
      const earlier = messageText(content);
      if (earlier !== undefined && MARKER_LINE.test(earlier)) return { ok: false, reason: 'repeated_block' };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[1]);
    } catch {
      return { ok: false, reason: 'json' };
    }
    const result = fields(parsed);
    if (!result) return { ok: false, reason: 'json' };

    const keys = Object.keys(result);
    if (
      keys.length !== 4 ||
      !('epic' in result) ||
      !('head' in result) ||
      !('verdict' in result) ||
      !('notes' in result)
    ) {
      return { ok: false, reason: 'keys' };
    }

    const verdict = result.verdict;
    if (verdict !== 'met' && verdict !== 'not_met') return { ok: false, reason: 'verdict' };
    if (result.epic !== expected.epic) return { ok: false, reason: 'epic' };

    const head = result.head;
    if (typeof head !== 'string' || (head !== '' && head !== expected.head)) return { ok: false, reason: 'head' };

    const notes = result.notes;
    if (typeof notes !== 'string') return { ok: false, reason: 'notes' };
    if (notes.length > MAX_NOTES) return { ok: false, reason: 'notes_too_long' };
    if (CONTROL.test(notes)) return { ok: false, reason: 'notes_control' };

    return { ok: true, verdict, notes };
  } catch {
    return { ok: false, reason: 'unexpected_error' };
  }
}
