import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Dispatcher } from '../../src/agent/dispatch.ts';
import { loadConfig } from '../../src/config.ts';
import { E2eController } from '../../src/e2e/controller.ts';
import { assessReleaseMerge } from '../../src/release/merge-evidence.ts';
import { createApp } from '../../src/server/app.ts';
import { DeliveryStore } from '../../src/store/deliveries.ts';
import { JobStore } from '../../src/store/jobs.ts';
import type { Forge } from '../../src/types/forge.ts';

test('a healthy process and a successful same-version E2E result surviving restart do not prove rollout identity', async (t) => {
  const repository = 'fixture/release';
  const e2eRepository = 'fixture/e2e';
  const version = '1.2.3-rc.2';
  const statusToken = 'fixture-rollout-status-token';
  const config = loadConfig({
    STATUS_TOKEN: statusToken,
    FORGE_WEBHOOK_SECRET: 'fixture-rollout-secret',
    FORGE_URL: 'https://forge.example',
    FORGE_TOKEN: 't'.repeat(40),
    OPENHANDS_API_URL: 'https://openhands.example',
    OPENHANDS_API_KEY: 'k'.repeat(24),
    ALLOWED_REPOS: [repository, e2eRepository].join(','),
    E2E_REPO: e2eRepository,
    LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222' } }),
  });
  assert.equal(config.mode, 'direct');

  const dir = await mkdtemp(join(tmpdir(), 'fh-release-rollout-status-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'jobs.json');
  const earlier = new JobStore(file);
  const started = Date.now() - 10_000;
  earlier.ledgerMeta.e2e = {
    version,
    trigger: 'manual',
    started,
    finished: started + 1000,
    error: null,
    results: [
      {
        scenario: 'delivery',
        ok: true,
        started,
        finished: started + 1000,
        cleanup: 'ok',
        cleanup_reason: null,
        cleanup_note: null,
        failed_step: null,
        reason: null,
        notes: null,
      },
    ],
  };
  await earlier.persist();

  const jobs = new JobStore(file);
  await jobs.load();
  const send = async () => assert.fail('reading status must not trigger E2E or contact the forge');
  const dispatcher = new Dispatcher(config, jobs, send);
  const controller = new E2eController({
    config,
    jobs,
    forge: {} as Forge,
    version,
    logger: console,
    notifier: { wants: () => false, notify() {} },
  });
  const server = createApp(
    config,
    new DeliveryStore(join(dir, 'deliveries.json')),
    send,
    console,
    dispatcher,
    controller,
  );
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  const get = async (path: string) => {
    const response = await fetch(base + path, {
      headers: { authorization: 'Bearer ' + statusToken },
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(await get('/healthz'), { status: 'ok' });
  const { e2e } = (await get('/status.json')) as {
    e2e: { version: string; last: NonNullable<typeof earlier.meta.e2e> };
  };
  assert.equal(e2e.version, version);
  assert.equal(e2e.last.version, version);
  assert.ok(e2e.last.results?.length);
  assert.equal(e2e.last.results[0].ok, true);
  assert.equal(e2e.last.results[0].cleanup, 'ok');

  const policy = {
    repository,
    tagPattern: 'v{version}',
    defaultBranch: 'main',
    prerelease: 'rc',
    requiredChecks: [{ source: 'image', name: 'E2E' }],
  };
  const proposal = { repository, tag: 'v1.2.3', pullRequest: 1, headSha: 'a'.repeat(40) };
  const mergeSha = 'b'.repeat(40);
  assert.deepEqual(
    assessReleaseMerge(
      policy,
      proposal,
      { ...proposal, mergeSha, baseBranch: 'main', merged: true },
      [{ ...policy.requiredChecks[0], commitSha: mergeSha, conclusion: 'success' }],
      { ...proposal, mergeSha, confirmed: true },
      {
        repository,
        verified: true,
        sameBaseTree: true,
        tag: 'v' + version,
        commitSha: 'c'.repeat(40),
        digest: 'sha256:' + 'd'.repeat(64),
        postRolloutE2e: e2e.last,
      },
    ),
    { status: 'blocked', reason: 'stable_post_rollout_e2e_missing' },
  );
});
