import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readNpmArtifactStatus } from '../../src/release/npm-status.ts';
import { createApp } from '../../src/server/app.ts';
import { DeliveryStore } from '../../src/store/deliveries.ts';
import { npmReleaseStatusJournal } from '../../tools/npm-release-stage.ts';
import { build, quiet } from '../helpers/direct.ts';

const binding = {
  repository: 'owner/private-package',
  version: '1.0.0',
  tag: 'v1.0.0',
  commitSha: 'a'.repeat(40),
  integrity: 'sha512-' + 'A'.repeat(86) + '==',
};

test('a protected journal reports the latest opaque artifact outcome; untrusted mounts and entries fail closed', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'fh-npm-status-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const path = join(temp, 'status');
  await mkdir(path, { mode: 0o700 });
  const record = npmReleaseStatusJournal(path);
  const proofFile = await record(binding, { phase: 'artifact', status: 'verified' });
  assert.equal(proofFile, undefined);
  await record(binding, { phase: 'artifact', status: 'blocked', reason: 'npm_changed' });
  await record(binding, { phase: 'deployment', status: 'opened', pullRequest: 122 });
  const summary = await readNpmArtifactStatus(path);
  assert.equal(summary.state, 'observed');
  if (summary.state !== 'observed') return;
  assert.equal(summary.verified, 0);
  assert.equal(summary.blocked, 1);
  assert.equal(summary.latest?.status, 'blocked');
  assert.doesNotMatch(JSON.stringify(summary), /private-package|sha512|npm_changed|pullRequest/);
  const alias = join(temp, 'alias');
  await symlink(path, alias);
  assert.deepEqual(await readNpmArtifactStatus(alias), { state: 'unavailable' });
  await chmod(path, 0o755);
  assert.deepEqual(await readNpmArtifactStatus(path), { state: 'unavailable' });
  await chmod(path, 0o700);
  const [event] = await readdir(path);
  await rm(join(path, event));
  await symlink('/dev/null', join(path, event));
  assert.deepEqual(await readNpmArtifactStatus(path), { state: 'unavailable' });
});

test('npm journal is visible after restart in authenticated status and metrics only', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'fh-npm-view-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  await npmReleaseStatusJournal(path)(binding, { phase: 'artifact', status: 'verified' });
  for (const privateView of [false, true]) {
    const { config, dispatcher } = await build({
      FORGEJO_NPM_ARTIFACT_STATUS_DIR: path,
      ...(privateView ? { STATUS_TOKEN: 'status-read-token' } : { STATUS_PUBLIC: '1' }),
    });
    const store = new DeliveryStore(join(path, 'deliveries-' + privateView + '.json'));
    await store.load();
    const app = createApp(
      config,
      store,
      async () => assert.fail('must not fetch any network evidence'),
      quiet,
      dispatcher,
    );
    const started = once(app, 'listening');
    app.listen(0, '127.0.0.1');
    await started;
    t.after(
      () =>
        new Promise<void>((done) => {
          app.close(() => done());
          app.closeAllConnections();
        }),
    );
    const address = app.address();
    assert.ok(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    const raw = await fetch(base + '/status.json');
    assert.equal(raw.status, privateView ? 401 : 200);
    assert.equal(((await raw.json()) as Record<string, unknown>).npm_artifacts, undefined);
    const options = { headers: privateView ? { authorization: 'Bearer status-read-token' } : {} };
    const obs = (
      (await (await fetch(base + '/status.json', options)).json()) as {
        npm_artifacts?: { verified: number; latest: { status: string } };
      }
    ).npm_artifacts;
    const metrics = await (await fetch(base + '/metrics', options)).text();
    const html = await (await fetch(base + '/status', options)).text();
    if (privateView) {
      assert.equal(obs?.verified, 1);
      assert.equal(obs?.latest.status, 'verified');
      assert.match(metrics, /forgehands_npm_artifact_releases\{result="verified"\} 1/);
      assert.match(html, /npm artifact verification/);
    } else {
      assert.equal(obs, undefined);
      assert.doesNotMatch(html, /npm artifact verification/);
      assert.doesNotMatch(metrics, /^forgehands_npm_artifact_/m);
    }
  }
});
