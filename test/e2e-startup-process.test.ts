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
import { JobStore } from '../src/store/jobs.ts';

const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const repo = 'fixture/restart';
const repoApi = '/api/v1/repos/' + repo;
const baseline = 'a'.repeat(40);
const statusToken = 'fixture-status-token-not-production';

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

function stop(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

test('the service process refuses intake before recovery and retries from the same ledger on next boot', {
  timeout: 15_000,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fh-process-e2e-restart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'jobs.json');
  const jobs = new JobStore(file);
  const running = {
    runId: '11111111-2222-4333-8444-555555555555',
    version: 'older',
    repository: repo,
    trigger: 'manual' as const,
    started: Date.now(),
    firstTicket: 10,
    defaultBranch: 'main',
    startTree: baseline,
    scenario: 'revert-on-red',
  };
  jobs.ledgerMeta.e2e = { running };
  await jobs.persist();
  const original = await readFile(file);

  let defaultBranch = 'changed';
  let reads = 0;
  let replacementLedger: unknown;
  const writes: string[] = [];
  const fake = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    const json = (body: unknown, status = 200) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (req.method !== 'GET') {
      writes.push(req.method + ' ' + path);
      json({}, 500);
    } else if (path === repoApi) {
      reads++;
      if (reads > 2) {
        // The replacement must see the successful recovery persisted before it reads its baseline.
        void readFile(file, 'utf8').then(
          (text) => {
            replacementLedger = JSON.parse(text).meta.e2e;
            json({}, 503); // Stop the replacement here; the separate replay test drives scenario completion.
          },
          () => json({}, 500),
        );
      } else json({ default_branch: defaultBranch });
    } else if (path === repoApi + '/branches/main') json({ commit: { id: baseline } });
    else if (path === repoApi + '/issues' || path === repoApi + '/pulls' || path === repoApi + '/branches') json([]);
    else json({}, 404);
  });
  const fixturePort = await listen(fake);
  t.after(() => stop(fake));
  const portReservation = createServer();
  const port = await listen(portReservation);
  await stop(portReservation);
  const fixture = 'http://127.0.0.1:' + fixturePort;
  const base = 'http://127.0.0.1:' + port;

  const start = () => {
    const child = spawn(process.execPath, [entry], {
      env: {
        PATH: process.env.PATH,
        HOST: '127.0.0.1',
        PORT: String(port),
        FORGE_WEBHOOK_SECRET: 'fixture-webhook-secret-only',
        OPENHANDS_API_URL: fixture,
        OPENHANDS_API_KEY: 'test-key-not-production',
        ALLOWED_REPOS: repo,
        E2E_REPO: repo,
        STATUS_TOKEN: statusToken,
        FORGE_URL: fixture,
        FORGE_TOKEN: 'test-token-not-production',
        LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222' } }),
        DATA_FILE: join(dir, 'deliveries.json'),
        JOBS_FILE: file,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (data) => {
        output += String(data);
      });
    const closed = once(child, 'close');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
    });
    return { closed, output: () => output };
  };

  const failed = start();
  assert.deepEqual(await failed.closed, [1, null]);
  assert.match(failed.output(), /E2E recovery default branch changed/);
  assert.doesNotMatch(failed.output(), /listening on/);
  assert.deepEqual(await readFile(file), original);
  assert.deepEqual(writes, []);

  defaultBranch = 'main';
  const retried = start();
  const deadline = Date.now() + 6_000;
  let status: { e2e?: { interrupted?: typeof running; running?: unknown } } | undefined;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(base + '/status.json', { headers: { Authorization: 'Bearer ' + statusToken } });
      if (response.ok) status = (await response.json()) as typeof status;
      // The response can already expose recovered state while the replacement request is still in flight.
      if (status?.e2e?.interrupted && status.e2e.running === null && replacementLedger) break;
    } catch {
      /* The child does not listen until recovery is complete. */
    }
    await sleep(20);
  }
  assert.ok(status?.e2e?.interrupted, retried.output());
  assert.equal(status.e2e.running, null);
  const final = new JobStore(file);
  await final.load();
  assert.equal(final.meta.e2e?.running, undefined);
  const interrupted = final.meta.e2e?.interrupted;
  assert.ok(interrupted && interrupted.interrupted >= running.started);
  assert.deepEqual(interrupted, { ...running, interrupted: interrupted.interrupted });
  assert.deepEqual(replacementLedger, { interrupted });
  assert.deepEqual(writes, []);
});
