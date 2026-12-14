import { type Decoder, decodeIssue } from '../utils/decoder.ts';

export const KNOWLEDGE_MAX_BYTES_LIMIT = 1048576;

export function isKnowledgeRequest(path: string, commit: string, maxBytes: number): boolean {
  return (
    typeof commit === 'string' &&
    /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) &&
    Number.isInteger(maxBytes) &&
    maxBytes >= 1 &&
    maxBytes <= KNOWLEDGE_MAX_BYTES_LIMIT &&
    typeof path === 'string' &&
    path.length <= 512 &&
    !/[\\%\u0000-\u001f\u007f-\u009f]/.test(path) &&
    path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..') &&
    /\.(?:md|markdown)$/.test(path.toLowerCase())
  );
}

export function knowledgeResponseCap(maxBytes: number): number {
  return Math.ceil(maxBytes / 3) * 4 + 8192;
}

// Reads a JSON body under a byte cap. A missing stream, a non-OK status, an oversized body, invalid UTF-8 or invalid JSON all end in
// `fail()`, which throws the caller's own error, so no remote text or credential reaches a log through a parser message.
export async function readJsonBody(response: Response, maxBytes: number, fail: () => never): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) fail();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (!response.ok) fail();
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) fail();
      chunks.push(part.value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
  } catch {
    fail();
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function readCappedBody(response: Response, cap: number): Promise<Uint8Array | null> {
  const body = response.body;
  if (!body) return new Uint8Array();
  if (Number(response.headers.get('content-length')) > cap) {
    await body.cancel().catch(() => undefined);
    return null;
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > cap) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

const decodeBase64Bytes: Decoder<Uint8Array> = (text) => {
  if (typeof text !== 'string') return decodeIssue('invalid_type');
  const compact = text.replace(/[\r\n]/g, '');
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) return decodeIssue('invalid_format');
  return { ok: true, value: new Uint8Array(Buffer.from(compact, 'base64')) };
};

export function decodeBase64(text: string): Uint8Array | null {
  const decoded = decodeBase64Bytes(text);
  return decoded.ok ? decoded.value : null;
}

export function decodeKnowledgeText(bytes: Uint8Array, maxBytes: number): string | null {
  if (bytes.length > maxBytes || bytes.some((byte) => byte < 32 && byte !== 9 && byte !== 10 && byte !== 13))
    return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}
