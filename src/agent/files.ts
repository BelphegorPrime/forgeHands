import { type Decoder, decodeIssue } from '../utils/decoder.ts';

// The files a ticket declares: bullet lines under a heading "Exact files" of its body, each starting with the path in backticks
// (``- `src/a.ts` (new)``). Anything after the closing backtick, such as a note in parentheses, is ignored. No section, no files.
const decodeDeclaredFiles: Decoder<string[]> = (body) => {
  if (typeof body !== 'string') return decodeIssue('invalid_type');
  const files: string[] = [];
  let inside = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s{0,3}#{1,6}\s/.test(line)) {
      inside = /^\s{0,3}#{1,6}\s*exact files\s*:?\s*$/i.test(line);
      continue;
    }
    if (!inside) continue;
    const match = /^\s*[-*+]\s+`([^`]+)`/.exec(line);
    if (match) files.push(match[1].trim().replace(/^\.?\//, ''));
  }
  return { ok: true, value: files };
};

export function parseDeclaredFiles(body: unknown): string[] {
  // Preserve the legacy coercion at the call site; the decoder accepts real text only.
  const result = decodeDeclaredFiles(String(body || ''));
  return result.ok ? result.value : [];
}
