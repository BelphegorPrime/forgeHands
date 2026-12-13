import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const token = 'synthetic-control-test-only';

test('drain script sends a reason, waits for the global scope and never resumes automatically', async (t) => {
  const records: { url?: string; method?: string; auth?: string; body: string }[] = [];
  let mode = 'normal';
  let polls = 0;
  let unreadable = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    records.push({ url: req.url, method: req.method, auth: req.headers.authorization, body });
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && req.url === '/api/control/drain') return res.end('{"scopes":[]}');
    if (req.method !== 'GET' || req.url !== '/api/control') return res.writeHead(404).end('{}');
    polls++;
    if (mode === 'unreadable') {
      unreadable++;
      return res.writeHead(503).end('{}');
    }
    const state = mode === 'timeout' || polls === 1 ? 'draining' : 'drained';
    const scope = mode === 'route' ? 'route:ai:ready' : 'global';
    return res.end(JSON.stringify({ scopes: [{ scope, state, active_runs: state === 'draining' ? 1 : 0 }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const run = (time: string) =>
    exec('sh', ['scripts/drain-and-wait.sh', time], {
      env: { PATH: process.env.PATH, FORGEHANDS_URL: `http://127.0.0.1:${address.port}`, CONTROL_TOKEN: token },
    });
  assert.match((await run('8')).stdout, /ForgeHands is drained/);
  mode = 'timeout';
  await assert.rejects(run('2'), /Timed out before ForgeHands reported drained/);
  mode = 'route';
  await assert.rejects(run('5'), /did not report a global drain/);
  mode = 'unreadable';
  await assert.rejects(run('5'), /Could not read the drain state/);
  assert.equal(unreadable, 1);
  assert.ok(records.filter((row) => row.method === 'GET').length >= 5);
  assert.equal(records.filter((row) => row.method === 'POST').length, 4);
  for (const entry of records) {
    assert.equal(entry.auth, 'Bearer ' + token);
    assert.ok(!entry.url?.includes(token));
    if (entry.method === 'POST') assert.deepEqual(JSON.parse(entry.body), { reason: 'drain before deploy' });
  }
});
