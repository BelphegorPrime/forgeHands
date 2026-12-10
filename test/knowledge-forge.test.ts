// @ts-nocheck -- fixtures are deliberately loose
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createTransport } from '../src/forge/index.ts';
import { test } from 'node:test';
import {
  KNOWLEDGE_MAX_BYTES_LIMIT,
  isKnowledgeRequest,
  knowledgeResponseCap,
  readCappedBody,
  decodeBase64,
  decodeKnowledgeText,
} from '../src/forge/knowledge.ts';

const commit = 'a'.repeat(40);

test('knowledge request accepts full 40- and 64-hex commits and Markdown paths', () => {
  assert.equal(isKnowledgeRequest('AGENTS.md', commit, 1), true);
  assert.equal(isKnowledgeRequest('docs/adr/0001-x.md', 'b'.repeat(64), KNOWLEDGE_MAX_BYTES_LIMIT), true);
  assert.equal(isKnowledgeRequest(`${'a'.repeat(503)}.MARKDOWN`, commit, 1), true);
});

test('knowledge request rejects absolute, empty-segment, dot, dotdot, backslash, percent, control-character, non-Markdown and overlong paths', () => {
  for (const path of [
    '/a.md',
    'a//b.md',
    './a.md',
    'a/../b.md',
    'a\\b.md',
    'a%2e.md',
    'a\u0000.md',
    'a\u0085.md',
    'a.txt',
    'a.md/',
    '',
    `${'a'.repeat(510)}.md`,
    null,
  ]) {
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
  const chunked = (close) =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          if (close) controller.close();
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
  assert.equal(await readCappedBody(chunked(false), 25), null);
  assert.equal(cancelled, true);
  assert.deepEqual(await readCappedBody(chunked(true), 30), Uint8Array.from(chunks.flatMap((chunk) => [...chunk])));
  cancelled = false;
  const declared = new Response(
    new ReadableStream({
      cancel() {
        cancelled = true;
      },
    }),
    {
      headers: { 'content-length': '1000' },
    },
  );
  assert.equal(await readCappedBody(declared, 10), null);
  assert.equal(cancelled, true);
  assert.deepEqual(await readCappedBody(new Response(null), 10), new Uint8Array());
});

for (const mode of ['declared length', 'streamed bytes']) {
  test(`capped body returns null for ${mode} overflow even if cancellation rejects`, async () => {
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(2));
        },
        cancel() {
          throw new Error('cancel failed');
        },
      }),
      mode === 'declared length' ? { headers: { 'content-length': '2' } } : undefined,
    );
    assert.equal(await readCappedBody(response, 1), null);
  });
}

test('capped body propagates stream read failures', async () => {
  const failure = new Error('read failed');
  const response = new Response(
    new ReadableStream({
      pull(controller) {
        controller.error(failure);
      },
    }),
  );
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

for (const forge of ['forgejo', 'gitea'] as const) {
  test(forge + ' transport caps successful responses without changing uncapped reads', async (t) => {
    const value = { message: 'Grüße' };
    const json = JSON.stringify(value);
    const cap = Buffer.byteLength(json);
    let destinationHits = 0;
    let observedClose!: () => void;
    const closed = new Promise<void>((resolve) => {
      observedClose = resolve;
    });
    let missingStatus = 403;
    const server = createServer((req, res) => {
      switch (req.url) {
        case '/api/v1/repos/team/example/json':
          res.end(json);
          break;
        case '/api/v1/repos/team/example/malformed':
          res.end('{');
          break;
        case '/api/v1/repos/team/example/redirect':
          res.writeHead(302, { location: '/destination' }).end();
          break;
        case '/destination':
          destinationHits++;
          res.end(json);
          break;
        case '/api/v1/repos/team/example/chunked': {
          const chunk = Buffer.alloc(4096, 32);
          const writer = setInterval(() => res.write(chunk), 20);
          res.once('close', () => {
            clearInterval(writer);
            observedClose();
          });
          res.write(chunk);
          break;
        }
        default:
          res.writeHead(404).end();
      }
    });
    t.after(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          });
          server.closeAllConnections();
        }),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    const url = 'http://127.0.0.1:' + address.port;
    const call = createTransport(
      { forge, timeoutMs: 2000, dryRun: false, dryRunRepos: new Set(), forgejo: { url, token: 'tok' } },
      fetch,
    );
    const repository = 'team/example';

    assert.deepEqual(await call(repository, 'GET', '/json', undefined, cap), value);
    assert.equal(await call(repository, 'GET', '/malformed', undefined, cap), null);
    assert.deepEqual(await call(repository, 'GET', '/json'), value);
    await assert.rejects(call(repository, 'GET', '/redirect', undefined, cap));
    assert.equal(destinationHits, 0);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.all([
        assert.rejects(call(repository, 'GET', '/chunked', undefined, 100), /GET \/chunked -> response too large/),
        Promise.race([
          closed,
          new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new Error('chunked response did not close within 2 seconds')), 2000);
          }),
        ]),
      ]);
    } finally {
      clearTimeout(deadline);
    }
  });
}

import { createForge } from '../src/forge/index.ts';

for (const kind of ['forgejo', 'gitea'] as const) {
  test(`${kind} reads pinned Markdown files and rejects unsafe or non-file responses`, async (t) => {
    const path = 'docs/adr/0001 x.md';
    const text = 'pinned knowledge';
    const encoded = Buffer.from(text).toString('base64');
    const invalids = [
      [{ type: 'file', path: 'x.md' }],
      { type: 'symlink' },
      { type: 'submodule' },
      { type: 'unknown' },
      { type: 'file', path: 'other.md', encoding: 'base64', content: encoded },
      { type: 'file', path: 'case-5.md', encoding: 'utf-8', content: encoded },
      { type: 'file', path: 'case-6.md', encoding: 'base64', content: 'abc' },
      { type: 'file', path: 'case-7.md', encoding: 'base64', content: '/w==' },
      { type: 'file', path: 'case-8.md', encoding: 'base64', content: 'AA==' },
      { type: 'file', path: 'case-9.md', encoding: 'base64', content: Buffer.from('01234567890').toString('base64') },
      { type: 'file', path: 'case-10.md', encoding: 'base64', content: Buffer.from('0123456789').toString('base64'), size: 11 },
    ];
    const caps = new Map([[9, 10], [10, 10]]);
    let missingStatus = 403;
    let destinationHits = 0;
    let chunkedClosed: Promise<void>;
    let requests = 0;
    const server = createServer((req, res) => {
      requests++;
      assert.equal(req.method, 'GET');
      assert.equal(req.headers.authorization, 'token tok');
      if (req.url === `/api/v1/repos/o/r/contents/${encodeURIComponent('docs')}/adr/0001%20x.md?ref=${commit}`) {
        res.end(
          JSON.stringify({ type: 'file', path, encoding: 'base64', content: encoded, size: Buffer.byteLength(text) }),
        );
        return;
      }
      if (req.url?.includes('/redirect')) {
        res.writeHead(302, { location: '/destination-hit' }).end();
        return;
      }
      if (req.url === '/destination-hit') {
        destinationHits++;
        res.end();
        return;
      }
      if (req.url?.includes('/chunked')) {
        chunkedClosed = new Promise<void>((resolve) => res.once('close', () => resolve()));
        const writer = setInterval(() => res.write(Buffer.alloc(4096)), 10);
        res.once('close', () => clearInterval(writer));
        res.write(Buffer.alloc(4096));
        return;
      }
      if (req.url?.includes('/symlink-file')) {
        const requestedPath = decodeURIComponent((req.url?.split('?')[0] ?? '').replace(/^.*\/contents\//, ''));
        res.end(JSON.stringify({ type: 'symlink', path: requestedPath }));
        return;
      }
      const marker = req.url?.split('?')[0];
      const caseMatch = req.url?.match(/case-(\d+)\.md/);
      const index = caseMatch ? Number(caseMatch[1]) : -1;
      if (index >= 0 && index < invalids.length) {
        res.end(JSON.stringify(invalids[index]));
        return;
      }
      if (marker?.endsWith('/missing.md')) {
        res.writeHead(missingStatus).end();
        missingStatus = missingStatus === 403 ? 404 : missingStatus === 404 ? 500 : 403;
        return;
      }
      const requestedPath = decodeURIComponent((req.url?.split('?')[0] ?? '').replace(/^.*\/contents\//, ''));
      res.end(
        JSON.stringify({
          type: 'file',
          path: requestedPath,
          encoding: 'base64',
          content: Buffer.from('0123456789').toString('base64'),
        }),
      );
    });
    t.after(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address()!;
    const config = {
      forge: kind,
      timeoutMs: 2000,
      dryRun: false,
      dryRunRepos: new Set(),
      forgejo: { url: `http://127.0.0.1:${address.port}`, token: 'tok' },
    };
    const forge = createForge(config, createTransport(config, fetch));
    assert.equal(await forge.readKnowledgeFile!('o/r', path, commit, 100), text);
    assert.equal(await forge.readKnowledgeFile!('o/r', 'redirect.md', commit, 100), null);
    assert.equal(destinationHits, 0);
    assert.equal(await forge.readKnowledgeFile!('o/r', 'chunked.md', commit, 100), null);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        chunkedClosed!,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('chunked response did not close within 2 seconds')), 2000);
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
    await assert.rejects(forge.readFile!('o/r', 'symlink-file/link.md', commit), /not a regular file/);
    for (let i = 0; i < invalids.length; i++)
      assert.equal(await forge.readKnowledgeFile!('o/r', `case-${i}.md`, commit, caps.get(i) ?? 100), null);
    for (const status of [403, 404, 500])
      assert.equal(await forge.readKnowledgeFile!('o/r', 'missing.md', commit, 100), null);
    assert.equal(await forge.readKnowledgeFile!('o/r', 'small.md', commit, 10), '0123456789');
    const before = requests;
    for (const bad of ['../x.md', '/etc/x.md', 'a%2e%2e/x.md', 'a.txt'])
      assert.equal(await forge.readKnowledgeFile!('o/r', bad, commit, 100), null);
    assert.equal(await forge.readKnowledgeFile!('o/r', path, 'main', 100), null);
    assert.equal(requests, before);
  });
}
