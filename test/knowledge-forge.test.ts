// @ts-nocheck -- fixtures are deliberately loose
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createTransport } from '#src/forge/index.js';
import {
  decodeBase64,
  decodeKnowledgeText,
  isKnowledgeRequest,
  KNOWLEDGE_MAX_BYTES_LIMIT,
  knowledgeResponseCap,
  readCappedBody,
} from '#src/forge/knowledge.js';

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
      { forge, timeoutMs: 2000, dryRun: false, dryRunRepos: new Set(), forgeAccess: { url, token: 'tok' } },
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

import { createForge } from '#src/forge/index.js';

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
      {
        type: 'file',
        path: 'case-10.md',
        encoding: 'base64',
        content: Buffer.from('0123456789').toString('base64'),
        size: 11,
      },
    ];
    const caps = new Map([
      [9, 10],
      [10, 10],
    ]);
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
      if (req.url?.split('?')[0].endsWith('/contents/link.md')) {
        res.end(JSON.stringify({ type: 'symlink', path: 'link.md' }));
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
      forgeAccess: { url: `http://127.0.0.1:${address.port}`, token: 'tok' },
    };
    const forge = createForge(config, createTransport(config, fetch));
    assert.equal(await forge.readKnowledgeFile!('o/r', path, commit, 100), text);
    assert.equal(await forge.readKnowledgeFile!('o/r', 'redirect.md', commit, 100), null);
    assert.equal(destinationHits, 0);
    assert.equal(await forge.readKnowledgeFile!('o/r', 'chunked.md', commit, 100), null);
    assert.ok(chunkedClosed, 'chunked request was not made');
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        chunkedClosed,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('chunked response did not close within 2 seconds')), 2000);
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
    await assert.rejects(forge.readFile!('o/r', 'link.md', commit), /not a regular file/);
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

// A real GitLab API double: it records every request and lets each test answer the tree and files endpoints.
async function gitlabKnowledgeServer(t, handler) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    handler(req, res);
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const config = {
    forge: 'gitlab',
    timeoutMs: 2000,
    dryRun: false,
    dryRunRepos: new Set(),
    forgeAccess: { url: `http://127.0.0.1:${address.port}`, token: 'tok' },
  };
  return { forge: createForge({ forge: 'gitlab' }, createTransport(config, fetch)), requests };
}

function gitlabQuery(url) {
  return new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '');
}

function gitlabJson(res, value) {
  res.end(JSON.stringify(value));
}

function gitlabKnowledgeFilePath(url) {
  return decodeURIComponent(url.split('/repository/files/')[1].split('?')[0]);
}

test('gitlab knowledge read checks the pinned tree before the file and encodes ref and path', async (t) => {
  const path = 'docs/adr/0001 x.md';
  const text = 'pinned knowledge';
  const entries = {
    'docs/adr/0001 x.md': { id: 'docs-blob', type: 'blob', mode: '100644' },
    'AGENTS.md': { id: 'root-blob', type: 'blob', mode: '100755' },
  };
  const { forge, requests } = await gitlabKnowledgeServer(t, (req, res) => {
    if (req.url.includes('/repository/tree?')) {
      const directory = gitlabQuery(req.url).get('path');
      gitlabJson(
        res,
        Object.entries(entries)
          .filter(([file]) => (directory === '' ? !file.includes('/') : file.startsWith(directory + '/')))
          .map(([file, entry]) => ({ ...entry, path: file })),
      );
      return;
    }
    const entry = entries[gitlabKnowledgeFilePath(req.url)];
    gitlabJson(res, {
      encoding: 'base64',
      content: Buffer.from(text).toString('base64'),
      blob_id: entry.id,
      size: Buffer.byteLength(text),
    });
  });

  assert.equal(await forge.readKnowledgeFile('o/r', path, commit, 100), text);
  assert.deepEqual(
    requests.map((request) => request.url),
    [
      `/api/v4/projects/o%2Fr/repository/tree?ref=${commit}&path=docs%2Fadr&per_page=100&page=1`,
      `/api/v4/projects/o%2Fr/repository/files/docs%2Fadr%2F0001%20x.md?ref=${commit}`,
    ],
  );
  assert.equal(requests[0].headers['private-token'], 'tok');
  assert.equal(requests[1].headers['private-token'], 'tok');

  assert.equal(await forge.readKnowledgeFile('o/r', 'AGENTS.md', commit, 100), text);
  assert.equal(requests[2].url, `/api/v4/projects/o%2Fr/repository/tree?ref=${commit}&path=&per_page=100&page=1`);
  assert.equal(requests[3].url, `/api/v4/projects/o%2Fr/repository/files/AGENTS.md?ref=${commit}`);
});

test('gitlab knowledge read accepts modes 100644 and 100755 only', async (t) => {
  const accepted = {
    'regular.md': { id: 'a', type: 'blob', mode: '100644' },
    'executable.md': { id: 'b', type: 'blob', mode: '100755' },
  };
  const rejected = [
    ['symlink.md', { id: 'c', type: 'blob', mode: '120000' }],
    ['submodule.md', { id: 'd', type: 'commit', mode: '160000' }],
    ['directory.md', { id: 'e', type: 'tree', mode: '040000' }],
    ['odd-mode.md', { id: 'f', type: 'blob', mode: '100664' }],
    ['tree-type.md', { id: 'g', type: 'tree', mode: '100644' }],
    ['commit-type.md', { id: 'h', type: 'commit', mode: '100644' }],
  ];
  const entries = { ...accepted, ...Object.fromEntries(rejected) };
  let files = 0;
  const { forge } = await gitlabKnowledgeServer(t, (req, res) => {
    if (req.url.includes('/repository/tree?')) {
      gitlabJson(
        res,
        Object.entries(entries).map(([file, entry]) => ({ ...entry, path: file })),
      );
      return;
    }
    files++;
    const entry = entries[gitlabKnowledgeFilePath(req.url)];
    gitlabJson(res, {
      encoding: 'base64',
      content: Buffer.from('regular text').toString('base64'),
      blob_id: entry.id,
    });
  });

  assert.equal(await forge.readKnowledgeFile('o/r', 'regular.md', commit, 100), 'regular text');
  assert.equal(await forge.readKnowledgeFile('o/r', 'executable.md', commit, 100), 'regular text');
  for (const [path] of rejected) assert.equal(await forge.readKnowledgeFile('o/r', path, commit, 100), null);
  assert.equal(files, 2, 'no files request for a mode or type that is not a regular file');
});

test('gitlab knowledge read finds the entry on a later tree page', async (t) => {
  const path = 'docs/late.md';
  const { forge, requests } = await gitlabKnowledgeServer(t, (req, res) => {
    if (req.url.includes('/repository/tree?')) {
      const page = Number(gitlabQuery(req.url).get('page'));
      const entries = Array.from({ length: 100 }, (_, i) => ({
        id: 'other-' + i,
        path: 'docs/other-' + i + '.md',
        type: 'blob',
        mode: '100644',
      }));
      if (page === 2) entries.splice(0, entries.length, { id: 'late', path, type: 'blob', mode: '100644' });
      gitlabJson(res, entries);
      return;
    }
    gitlabJson(res, {
      encoding: 'base64',
      content: Buffer.from('late text').toString('base64'),
      blob_id: 'late',
    });
  });

  assert.equal(await forge.readKnowledgeFile('o/r', path, commit, 100), 'late text');
  assert.equal(requests.length, 3);
  assert.match(requests[1].url, /page=2$/);
});

test('gitlab knowledge read returns null when the file is not in the tree, on 404, 403 and 500', async (t) => {
  let status = 404;
  const { forge } = await gitlabKnowledgeServer(t, (req, res) => {
    if (req.url.includes('/repository/tree?')) {
      gitlabJson(
        res,
        gitlabQuery(req.url).get('path') === ''
          ? [{ id: 'error', path: 'error.md', type: 'blob', mode: '100644' }]
          : [],
      );
      return;
    }
    res.writeHead(status).end();
  });

  assert.equal(await forge.readKnowledgeFile('o/r', 'missing.md', commit, 100), null);
  for (const next of [404, 403, 500]) {
    status = next;
    assert.equal(await forge.readKnowledgeFile('o/r', 'error.md', commit, 100), null, 'HTTP ' + next);
  }
});

test('gitlab knowledge read returns null when the blob id of the file differs from the tree entry', async (t) => {
  const { forge } = await gitlabKnowledgeServer(t, (req, res) => {
    if (req.url.includes('/repository/tree?')) {
      gitlabJson(res, [{ id: 'tree-id', path: 'id.md', type: 'blob', mode: '100644' }]);
      return;
    }
    gitlabJson(res, {
      encoding: 'base64',
      content: Buffer.from('text').toString('base64'),
      blob_id: 'file-id',
    });
  });

  assert.equal(await forge.readKnowledgeFile('o/r', 'id.md', commit, 100), null);
});

test('gitlab knowledge read returns null for a redirect and does not follow it', async (t) => {
  let destinationHits = 0;
  const { forge, requests } = await gitlabKnowledgeServer(t, (req, res) => {
    if (req.url.includes('/repository/tree?')) {
      gitlabJson(res, [{ id: 'redirect', path: 'redirect.md', type: 'blob', mode: '100644' }]);
      return;
    }
    if (req.url === '/destination') {
      destinationHits++;
      res.end();
      return;
    }
    res.writeHead(302, { location: '/destination' }).end();
  });

  assert.equal(await forge.readKnowledgeFile('o/r', 'redirect.md', commit, 100), null);
  assert.equal(destinationHits, 0);
  assert.equal(requests.length, 2);
});

test('gitlab knowledge read cancels an oversized chunked response', async (t) => {
  let chunkedClosed;
  const { forge } = await gitlabKnowledgeServer(t, (req, res) => {
    if (req.url.includes('/repository/tree?')) {
      gitlabJson(res, [{ id: 'chunked', path: 'chunked.md', type: 'blob', mode: '100644' }]);
      return;
    }
    chunkedClosed = new Promise((resolve) => res.once('close', () => resolve()));
    const writer = setInterval(() => res.write(Buffer.alloc(4096)), 10);
    res.once('close', () => clearInterval(writer));
    res.write(Buffer.alloc(4096));
  });

  assert.equal(await forge.readKnowledgeFile('o/r', 'chunked.md', commit, 100), null);
  assert.ok(chunkedClosed, 'chunked request was not made');
  let deadline;
  try {
    await Promise.race([
      chunkedClosed,
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('chunked response did not close within 2 seconds')), 2000);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
});

test('gitlab knowledge read returns null above the byte limit, for malformed base64, invalid UTF-8 and NUL bytes', async (t) => {
  const payloads = {
    'oversize.md': Buffer.from('01234567890').toString('base64'),
    'malformed.md': 'abc',
    'invalid-utf8.md': Buffer.from(Uint8Array.of(0xff, 0xfe)).toString('base64'),
    'nul.md': Buffer.from(Uint8Array.of(0x68, 0x00)).toString('base64'),
  };
  const { forge } = await gitlabKnowledgeServer(t, (req, res) => {
    if (req.url.includes('/repository/tree?')) {
      gitlabJson(
        res,
        Object.keys(payloads).map((path) => ({ id: path, path, type: 'blob', mode: '100644' })),
      );
      return;
    }
    const path = gitlabKnowledgeFilePath(req.url);
    gitlabJson(res, { encoding: 'base64', content: payloads[path], blob_id: path });
  });

  for (const path of Object.keys(payloads))
    assert.equal(await forge.readKnowledgeFile('o/r', path, commit, path === 'oversize.md' ? 10 : 100), null, path);
});

test('gitlab knowledge read never sends a request for a traversal path or a branch name', async (t) => {
  const { forge, requests } = await gitlabKnowledgeServer(t, (_req, res) => {
    res.writeHead(500).end();
  });

  for (const bad of ['../x.md', '/etc/x.md', 'a%2e%2e/x.md', 'a.txt'])
    assert.equal(await forge.readKnowledgeFile('o/r', bad, commit, 100), null);
  assert.equal(await forge.readKnowledgeFile('o/r', 'ok.md', 'main', 100), null);
  assert.equal(requests.length, 0);
});

// Live smoke checks against a real forge. They run only when KNOWLEDGE_SMOKE_FORGE is set, so `npm test` stays offline.
//
// Variables:
//   KNOWLEDGE_SMOKE_FORGE  `forgejo`, `gitea` or `gitlab`; when unset the smoke test is skipped.
//   FORGE_URL              base URL of the forge; falls back to FORGEJO_URL (the name an agent run has).
//   FORGE_TOKEN            read-only token; falls back to FORGEJO_TOKEN. Nothing is created or changed.
//   KNOWLEDGE_SMOKE_REPO   `owner/name` (GitLab: `group/project`) of a repository with an AGENTS.md in its root;
//                          default `marcel/forgeHands` for forgejo, required for gitea and gitlab.
const smokeForge = process.env.KNOWLEDGE_SMOKE_FORGE;
const SMOKE_KINDS = ['forgejo', 'gitea', 'gitlab'] as const;

test(
  'live smoke: pinned AGENTS.md read succeeds, one byte limit is refused',
  smokeForge === undefined ? { skip: 'KNOWLEDGE_SMOKE_FORGE is not set' } : {},
  async () => {
    assert.ok(SMOKE_KINDS.includes(smokeForge), 'KNOWLEDGE_SMOKE_FORGE must be forgejo, gitea or gitlab');
    const kind = smokeForge;
    const url = process.env.FORGE_URL ?? process.env.FORGEJO_URL;
    const token = process.env.FORGE_TOKEN ?? process.env.FORGEJO_TOKEN;
    assert.ok(url, 'FORGE_URL or FORGEJO_URL is required when KNOWLEDGE_SMOKE_FORGE is set');
    assert.ok(token, 'FORGE_TOKEN or FORGEJO_TOKEN is required when KNOWLEDGE_SMOKE_FORGE is set');
    const repository = process.env.KNOWLEDGE_SMOKE_REPO ?? (kind === 'forgejo' ? 'marcel/forgeHands' : undefined);
    assert.ok(repository, 'KNOWLEDGE_SMOKE_REPO (owner/name) is required for ' + kind);

    const transport = createTransport(
      { forge: kind, timeoutMs: 15000, dryRun: false, dryRunRepos: new Set(), forgeAccess: { url, token } },
      fetch,
    );
    const forge = createForge({ forge: kind }, transport);

    const info = await transport(repository, 'GET', '');
    const branch = info?.default_branch;
    assert.ok(typeof branch === 'string' && branch.length > 0, 'GET the repository did not return default_branch');
    const tip = await forge.branchTip(repository, branch);
    assert.match(
      tip ?? '',
      /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/,
      'branchTip(' + branch + ') did not return a full commit id',
    );

    const text = await forge.readKnowledgeFile(repository, 'AGENTS.md', tip, 262144);
    assert.ok(typeof text === 'string' && text.length > 0, 'AGENTS.md at ' + tip + ' was not read');
    // Assert a boolean so a failed check never prints the returned file's contents.
    assert.ok(
      (await forge.readKnowledgeFile(repository, 'AGENTS.md', tip, 1)) === null,
      'one-byte limit must refuse the file',
    );
    assert.ok(
      (await forge.readKnowledgeFile(repository, 'AGENTS.md', 'a'.repeat(40), 262144)) === null,
      'unknown commit must refuse the file',
    );
    assert.ok(
      (await forge.readKnowledgeFile(repository, 'does-not-exist.md', tip, 262144)) === null,
      'missing path must refuse the file',
    );
  },
);
