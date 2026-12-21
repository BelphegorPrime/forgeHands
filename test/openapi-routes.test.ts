// @ts-nocheck -- text scan of sources, no server import
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import * as yaml from 'yaml';

const ROOT = join(import.meta.dirname, '..');

// Extraction rules (text scan, no import of the server):
// 1. src/server/app.ts: every string literal starting with "/" that is compared
//    with pathname, statusPath or req.url, or tested with startsWith. The literal
//    "/assets/" maps to the document path /assets/{file}. The route / itself is real
//    (pathname === "/").
// 2. src/server/app.ts: attachWebSocket(... "/dashboard/ws" ...) is the websocket path.
// 3. src/forge/{forgejo,gitea,gitlab}/index.ts: webhookPath ... = '/webhooks/...'.
// 4. src/server/app.ts: the route table entries { method, path } of SERVER_ROUTES (see router.ts).
//    A table path ending in "/**" maps to its prefix, so "/assets/**" is the document path /assets/{file}.

function unquote(s: string): string {
  return s.slice(1, -1);
}

async function servedPaths(): Promise<string[]> {
  const paths: string[] = [];
  const app = await readFile(join(ROOT, 'src/server/app.ts'), 'utf8');

  // String literals starting with "/" compared with pathname/statusPath/req.url
  for (const match of app.matchAll(/(?:pathname|statusPath|req\.url)[^=]*===\s*("([^"]*)"|'([^']*)')/g)) {
    const lit = match[2] ?? match[3];
    if (lit.startsWith('/')) paths.push(lit);
  }

  // String literals tested with startsWith
  for (const match of app.matchAll(/\.startsWith\s*\(\s*("([^"]*)"|'([^']*)')/g)) {
    const lit = match[2] ?? match[3];
    if (lit.startsWith('/')) paths.push(lit);
  }

  // Route table entries: { method: 'GET', path: '/x' }
  for (const match of app.matchAll(/\{\s*method:\s*(?:'[A-Z]+'|undefined),\s*path:\s*'(\/[^']*)'/g)) {
    paths.push(match[1]);
  }

  // attachWebSocket(... "/path" ...)
  for (const match of app.matchAll(/attachWebSocket\s*\([^,]*,\s*("([^"]+)"|'([^']+)')/g)) {
    const lit = match[2] ?? match[3];
    paths.push(lit);
  }

  // webhookPath from each forge
  for (const forge of ['forgejo', 'gitea', 'gitlab', 'github']) {
    const src = await readFile(join(ROOT, `src/forge/${forge}/index.ts`), 'utf8');
    for (const match of src.matchAll(/webhookPath[^=]*=\s*("([^"]+)"|'([^']+)')/g)) {
      const lit = match[2] ?? match[3];
      paths.push(lit);
    }
  }

  // Map /assets/ to /assets/{file}
  return paths.map((p) => (p === '/assets/' || p === '/assets/**' ? '/assets/{file}' : p));
}

async function documentedPaths(): Promise<Record<string, string[]>> {
  const doc = yaml.parse(await readFile(join(ROOT, 'openapi.yaml'), 'utf8'));
  const result: Record<string, string[]> = {};
  for (const [path, methods] of Object.entries(doc.paths as Record<string, unknown>)) {
    result[path] = Object.keys(methods as Record<string, unknown>).map((m) => m.toLowerCase());
  }
  return result;
}

test('every served path is documented in openapi.yaml', async () => {
  const served = await servedPaths();
  const documented = await documentedPaths();
  const missing = served.filter((p) => !(p in documented));
  assert.equal(missing.length, 0, `served paths not documented in openapi.yaml: ${missing.join(', ')}`);
});

test('every documented path in openapi.yaml is served', async () => {
  const served = await servedPaths();
  const documented = await documentedPaths();
  const missing = Object.keys(documented).filter((p) => !served.includes(p));
  assert.equal(missing.length, 0, `openapi.yaml paths not served: ${missing.join(', ')}`);
});

test('documented methods match the served routes', async () => {
  const documented = await documentedPaths();
  const postOnly = [
    '/webhooks/forgejo',
    '/webhooks/gitea',
    '/webhooks/gitlab',
    '/webhooks/github',
    '/api/control/drain',
    '/api/control/pause',
    '/api/control/resume',
    '/api/control/status-sessions/revoke',
    '/api/decisions/resolve',
  ];
  for (const [path, methods] of Object.entries(documented)) {
    const expected =
      path === '/api/control/limits'
        ? ['delete', 'post']
        : path === '/api/control/priority'
          ? ['get', 'post']
          : postOnly.includes(path)
            ? ['post']
            : ['get'];
    assert.deepEqual([...methods].sort(), expected, `unexpected methods for ${path}: ${methods.join(', ')}`);
  }
});
