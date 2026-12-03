// @ts-nocheck -- fixtures are deliberately loose
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  KNOWLEDGE_MAX_BYTES_LIMIT, isKnowledgeRequest, knowledgeResponseCap, readCappedBody, decodeBase64, decodeKnowledgeText,
} from '../src/forge/knowledge.ts';

const commit = 'a'.repeat(40);

test('knowledge request accepts full 40- and 64-hex commits and Markdown paths', () => {
  assert.equal(isKnowledgeRequest('AGENTS.md', commit, 1), true);
  assert.equal(isKnowledgeRequest('docs/adr/0001-x.md', 'b'.repeat(64), KNOWLEDGE_MAX_BYTES_LIMIT), true);
  assert.equal(isKnowledgeRequest(`${'a'.repeat(503)}.MARKDOWN`, commit, 1), true);
});

test('knowledge request rejects absolute, empty-segment, dot, dotdot, backslash, percent, control-character, non-Markdown and overlong paths', () => {
  for (const path of ['/a.md', 'a//b.md', './a.md', 'a/../b.md', 'a\\b.md', 'a%2e.md', 'a\u0000.md',
    'a\u0085.md', 'a.txt', 'a.md/', '', `${'a'.repeat(510)}.md`, null]) {
    assert.equal(isKnowledgeRequest(path, commit, 1), false, JSON.stringify(path));
  }
});

test('knowledge request rejects malformed commits and bad limits', () => {
  for (const invalid of ['main', 'A'.repeat(40), 'g'.repeat(40), 'a'.repeat(39), 'a'.repeat(41), null]) {
    assert.equal(isKnowledgeRequest('a.md', invalid, 1), false);
  }
  for (const limit of [0, -1, 1.5, KNOWLEDGE_MAX_BYTES_LIMIT + 1, NaN, '1']) {
    assert.equal(isKnowledgeRequest('a.md', commit, limit), false);
  }
});

test('capped body returns bytes within the cap and cancels overflow', async () => {
  let cancelled = false;
  const chunks = [1, 2, 3].map((n) => new Uint8Array(10).fill(n));
  const chunked = (close) => new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (close) controller.close();
    },
    cancel() { cancelled = true; },
  }));
  assert.equal(await readCappedBody(chunked(false), 25), null);
  assert.equal(cancelled, true);
  assert.deepEqual(await readCappedBody(chunked(true), 30), Uint8Array.from(chunks.flatMap((chunk) => [...chunk])));
  cancelled = false;
  const declared = new Response(new ReadableStream({ cancel() { cancelled = true; } }), {
    headers: { 'content-length': '1000' },
  });
  assert.equal(await readCappedBody(declared, 10), null);
  assert.equal(cancelled, true);
  assert.deepEqual(await readCappedBody(new Response(null), 10), new Uint8Array());
});

for (const mode of ['declared length', 'streamed bytes']) {
  test(`capped body returns null for ${mode} overflow even if cancellation rejects`, async () => {
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(2)); },
      cancel() { throw new Error('cancel failed'); },
    }), mode === 'declared length' ? { headers: { 'content-length': '2' } } : undefined);
    assert.equal(await readCappedBody(response, 1), null);
  });
}

test('capped body propagates stream read failures', async () => {
  const failure = new Error('read failed');
  const response = new Response(new ReadableStream({
    pull(controller) { controller.error(failure); },
  }));
  await assert.rejects(readCappedBody(response, 1), (error) => error === failure);
});

test('base64 decoding is strict', () => {
  assert.deepEqual(decodeBase64('aG\r\nk=\n'), Uint8Array.of(104, 105));
  for (const invalid of ['@@@@', 'abc', 'ab=c', 'ab =']) assert.equal(decodeBase64(invalid), null);
});

test('knowledge text decoding rejects oversized, NUL, invalid UTF-8 and control bytes', () => {
  const text = 'héllo ✓';
  const bytes = new TextEncoder().encode(text);
  assert.equal(decodeKnowledgeText(bytes, bytes.length), text);
  assert.equal(decodeKnowledgeText(bytes, bytes.length - 1), null);
  for (const invalid of [[0x68, 0x00], [0xff, 0xfe], [0x1b]]) {
    assert.equal(decodeKnowledgeText(Uint8Array.from(invalid), 10), null);
  }
  assert.equal(decodeKnowledgeText(Uint8Array.of(9, 10, 13), 3), '\t\n\r');
  assert.equal(decodeKnowledgeText(Uint8Array.of(0xef, 0xbb, 0xbf, 0x61), 4), 'a');
});

test('response cap leaves room for base64', () => {
  assert.equal(knowledgeResponseCap(3), 8196);
  assert.equal(knowledgeResponseCap(1), 8196);
  assert.equal(knowledgeResponseCap(30000), 48192);
});
