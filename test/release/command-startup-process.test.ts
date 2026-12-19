import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { JobStore } from '#src/store/jobs.js';
import { signPayload } from '#src/webhook/security.js';

const entry = fileURLToPath(new URL('../../dist/src/index.js', import.meta.url));
const repo = 'fixture/release-restart';
const secret = 'fixture-webhook-secret-only';

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

function stop(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

test('the real entry point records only a release receipt and dedupes a redelivery after shutdown', {
  timeout: 15_000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fh-release-command-process-'));
  const dataFile = join(dir, 'deliveries.json');
  const jobsFile = join(dir, 'jobs.json');
  await new JobStore(jobsFile).persist();
  const originalJobs = await readFile(jobsFile);

  const upstreamRequests: string[] = [];
  const upstream = createServer((req, res) => {
    upstreamRequests.push(req.method + ' ' + req.url);
    if (req.method === 'GET' && req.url === '/api/v1/user') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ login: 'fixture-agent' }));
      return;
    }
    if (
      req.method === 'GET' &&
      req.url === '/api/v1/repos/' + repo + '/issues?state=open&type=issues&limit=25&page=1'
    ) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('[]');
      return;
    }
    // The label sync at start: no label exists yet, so each configured label is created. A failure here would be retried by the
    // HTTP client and hold the process past its shutdown, so the fixture answers like a healthy forge.
    if (req.method === 'GET' && req.url === '/api/v1/repos/' + repo + '/labels?limit=100') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('[]');
      return;
    }
    if (req.method === 'POST' && req.url === '/api/v1/repos/' + repo + '/labels') {
      res.writeHead(201, { 'content-type': 'application/json' }).end('{"id":1}');
      return;
    }
    res.writeHead(500).end();
  });
  const shutdowns: (() => Promise<unknown[]>)[] = [];
  t.after(async () => {
    try {
      const results = await Promise.allSettled(shutdowns.map((shutdown) => shutdown()));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    } finally {
      try {
        await stop(upstream);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });
  const fixture = 'http://127.0.0.1:' + (await listen(upstream));
  const reservation = createServer();
  const port = await listen(reservation);
  await stop(reservation);
  const base = 'http://127.0.0.1:' + port;

  async function start(enabled: boolean) {
    const child = spawn(process.execPath, [entry], {
      env: {
        PATH: process.env.PATH,
        HOST: '127.0.0.1',
        PORT: String(port),
        FORGE: 'forgejo',
        FORGE_WEBHOOK_SECRET: secret,
        FORGE_URL: fixture,
        FORGE_TOKEN: 'fixture-forge-token-only',
        OPENHANDS_API_URL: fixture,
        OPENHANDS_API_KEY: 'fixture-openhands-token-only',
        ALLOWED_REPOS: repo,
        ALLOWED_SENDERS: 'release-operator',
        HUMAN_LOGIN: 'release-operator',
        RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
        COMMENT_RESTARTS: '1',
        LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222' } }),
        REVIEW_SWEEP_MINUTES: '0',
        LEDGER_SYNC_HOURS: '0',
        DATA_FILE: dataFile,
        JOBS_FILE: jobsFile,
        ...(enabled ? { FORGEJO_RELEASE_COMMAND_RECORD: '1' } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (data) => {
        output += String(data);
      });
    const closed = once(child, 'close');
    const waitForClose = () => Promise.race([closed, sleep(1_000, null, { ref: false })]);
    let stopping: Promise<unknown[]> | undefined;
    const shutdown = () =>
      (stopping ??= (async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        const terminated = await waitForClose();
        if (terminated) return terminated;
        child.kill('SIGKILL');
        const killed = await waitForClose();
        assert.ok(killed, 'ForgeHands did not close after SIGKILL: ' + output);
        return killed;
      })());
    shutdowns.push(shutdown);
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        const response = await fetch(base + '/healthz', { signal: AbortSignal.timeout(300) });
        await response.arrayBuffer();
        if (response.ok && output.includes('ForgeHands (direct mode) listening')) return shutdown;
      } catch {
        // The socket is not open while the child loads its stores.
      }
      await sleep(20);
    }
    assert.fail('ForgeHands did not start: ' + output);
  }

  async function post(delivery: string, action = 'created', signed = true) {
    const body = Buffer.from(
      JSON.stringify({
        action,
        repository: { full_name: repo },
        issue: { number: 12, state: 'open' },
        sender: { login: 'release-operator' },
        comment: { id: 51, body: '/forgehands release', user: { login: 'release-operator' } },
      }),
    );
    const res = await fetch(base + '/webhooks/forgejo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-event': 'issue_comment',
        'x-forgejo-delivery': delivery,
        'x-forgejo-signature': signed ? signPayload(secret, body) : 'invalid',
      },
      body,
      signal: AbortSignal.timeout(2_000),
    });
    return { code: res.status, body: await res.json() };
  }

  const shutdownOff = await start(false);
  assert.deepEqual(await post('default-off'), { code: 202, body: { status: 'ignored' } });
  assert.deepEqual(await shutdownOff(), [0, null]);
  await assert.rejects(readFile(dataFile), { code: 'ENOENT' });

  const shutdownOn = await start(true);
  assert.equal((await post('bad-signature', 'created', false)).code, 401);
  assert.deepEqual(await post('edited', 'edited'), { code: 202, body: { status: 'ignored' } });
  await assert.rejects(readFile(dataFile), { code: 'ENOENT' });
  assert.deepEqual(await post('first-delivery'), {
    code: 202,
    body: { status: 'recorded', delivery_id: 'first-delivery' },
  });
  const receipt = await readFile(dataFile);
  const record = JSON.parse(receipt.toString('utf8'));
  const key = 'forgejo-release-comment:' + repo + ':12:51';
  assert.deepEqual(Object.keys(record), [key]);
  assert.ok(Number.isSafeInteger(record[key]) && record[key] > 0);
  assert.deepEqual(await shutdownOn(), [0, null]);

  const shutdownRestart = await start(true);
  assert.deepEqual(await post('changed-delivery-header'), {
    code: 200,
    body: { status: 'duplicate', delivery_id: 'changed-delivery-header' },
  });
  assert.deepEqual(await shutdownRestart(), [0, null]);
  assert.deepEqual(await readFile(dataFile), receipt);
  assert.deepEqual(await readFile(jobsFile), originalJobs);
  // The background inbox may identify its reader and scan once at startup. The release receipt itself must not call upstream.
  // The label sync at start reads the repository's labels and creates the configured ones that are missing (src/agent/label-sync.ts).
  const allowedInbox = new Set([
    'GET /api/v1/user',
    'GET /api/v1/repos/' + repo + '/issues?state=open&type=issues&limit=25&page=1',
    'GET /api/v1/repos/' + repo + '/labels?limit=100',
    'POST /api/v1/repos/' + repo + '/labels',
  ]);
  assert.deepEqual(
    upstreamRequests.filter((request) => !allowedInbox.has(request)),
    [],
  );
});
