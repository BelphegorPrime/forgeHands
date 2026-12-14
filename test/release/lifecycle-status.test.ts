import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createForgejoReleaseStatus, type ReleaseStatus } from '../../src/forge/forgejo/release-status.ts';
import { createApp } from '../../src/server/app.ts';
import { DeliveryStore } from '../../src/store/deliveries.ts';
import { build, quiet } from '../helpers/direct.ts';

const primary = 'marcel/forgehands';
const target = 'marcel/infrastructure';
const commit = 'a'.repeat(40);
const digest = 'sha256:' + 'b'.repeat(64);
const version = '1.0.0-rc.10';
const tag = 'v' + version;
const project = { full_name: primary };
const deployRepo = { full_name: target };
const artifactLine = 'Verified image: ghcr.io/belphegorprime/forgehands@' + digest;
const commitLine = 'Merge commit: ' + commit;
const draft = {
  number: 12,
  state: 'open',
  draft: true,
  head: { ref: 'release/rc/' + version, sha: commit, repo: project },
  base: { ref: 'master', repo: project },
};
const release = {
  id: 8,
  draft: false,
  prerelease: true,
  tag_name: tag,
  target_commitish: commit,
  body: commitLine + '\n' + artifactLine,
};
const deployment = {
  number: 20,
  state: 'open',
  head: { ref: 'deploy/release/' + tag, repo: deployRepo },
  base: { repo: deployRepo },
  body: ['Verified release record: 8', 'Release commit: ' + commit, artifactLine].join('\n'),
};
const run = {
  id: 41,
  title: 'Confirm RC rollout ' + tag + ' ' + commit + ' ' + digest,
  workflow_id: 'rc-confirm-rollout.yaml',
  event: 'workflow_dispatch',
  trigger_event: 'workflow_dispatch',
  prettyref: 'master',
  is_fork_pull_request: false,
  is_ref_deleted: false,
  repository: project,
  status: 'success',
};
const tagRow = { name: tag, commit: { sha: commit } };

test('release status reports only exact-tag evidence and caches the allowlisted deployment lookup', async () => {
  let now = 0;
  let pulls: unknown[] = [draft];
  let tags: unknown[] = [];
  let releases: unknown[] = [];
  let runs: unknown[] = [];
  let deployments: unknown[] = [deployment];
  const calls: string[] = [];
  const read = createForgejoReleaseStatus(
    async (repo, method, path, body, cap) => {
      assert.equal(method, 'GET');
      assert.equal(body, undefined);
      assert.ok(cap && cap <= 512 * 1024);
      calls.push(repo + path);
      if (repo === target && path.startsWith('/pulls?')) return deployments;
      assert.equal(repo, primary);
      if (path.startsWith('/pulls?')) return pulls;
      if (path.startsWith('/tags?')) return tags;
      if (path.startsWith('/releases?')) return releases;
      if (path.startsWith('/actions/runs?')) return { workflow_runs: runs };
      throw Error('unexpected path');
    },
    () => now,
  );
  assert.equal((await read()).rows[0].state, 'preparing');
  assert.equal(calls.length, 4);
  pulls = [{ ...draft, draft: false }];
  assert.equal((await read()).rows[0].state, 'preparing');
  assert.equal(calls.length, 4);
  const refresh = async (repo?: string) => {
    now += 30_001;
    return (await read(repo)).rows[0];
  };
  assert.equal((await refresh()).state, 'waiting_for_merge');
  pulls = [{ ...draft, merged: true, state: 'closed', merge_commit_sha: commit }];
  assert.equal((await refresh()).state, 'waiting_for_tag');
  tags = [tagRow];
  releases = [{ ...release, target_commitish: 'c'.repeat(40) }];
  assert.equal((await refresh()).state, 'tagged');
  releases = [release];
  runs = [{ ...run, title: run.title.replace(digest, 'sha256:' + 'd'.repeat(64)) }];
  const recorded = await refresh();
  assert.equal(recorded.state, 'artifact_recorded');
  assert.equal(recorded.rollout, null);
  runs = [{ ...run, repository: deployRepo }];
  assert.equal((await refresh(target)).rollout, null);
  runs = [run, { ...run, id: 42, status: 'failure' }];
  const proposed = await refresh(target);
  assert.equal(proposed.state, 'deployment_proposed');
  assert.deepEqual(proposed.deployment, { repository: target, pull_request: 20 });
  assert.deepEqual(proposed.rollout, { run: 42, result: 'confirmation_failed' });
  runs = [run];
  deployments = [deployment, { ...deployment, number: 22 }];
  const ambiguous = await refresh(target);
  assert.equal(ambiguous.deployment, null);
  assert.deepEqual(ambiguous.rollout, { run: 41, result: 'passed' });
  tags = [tagRow, { ...tagRow, commit: { sha: 'c'.repeat(40) } }];
  assert.equal((await refresh(target)).state, 'waiting_for_tag');
});

test('release status does not invent an empty success when no forge evidence is readable', async () => {
  const read = createForgejoReleaseStatus(async () => {
    throw Error('offline');
  });
  assert.deepEqual(await read(), { available: false, rows: [] });
});

test('authenticated HTML and JSON show enrolled release data while public and denied requests perform no reads', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'fh-release-status-http-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const password = 'status-secret-123456789';
  let reads = 0;
  let privateBase = '';
  for (const isPrivate of [false, true]) {
    const { config, dispatcher } = await build({
      ALLOWED_REPOS: primary,
      FORGE_URL: 'https://git.szb.marcel.codes',
      FORGE_TOKEN: 'forge-token-123456789',
      RELEASE_REPOS: JSON.stringify({ [primary]: {} }),
      ...(isPrivate ? { STATUS_TOKEN: password } : { STATUS_PUBLIC: '1' }),
    });
    const store = new DeliveryStore(join(temp, (isPrivate ? 'private' : 'public') + '.json'));
    await store.load();
    const app = createApp(
      config,
      store,
      async (target, init) => {
        reads += 1;
        const url = new URL(String(target));
        assert.equal(init?.method, 'GET');
        assert.equal(url.origin, 'https://git.szb.marcel.codes');
        assert.ok(url.pathname.startsWith('/api/v1/repos/' + primary + '/'));
        return Response.json(url.pathname.endsWith('/pulls') ? [draft] : []);
      },
      quiet,
      dispatcher,
    );
    const started = once(app, 'listening');
    app.listen(0, '127.0.0.1');
    await started;
    t.after(
      () =>
        new Promise<void>((resolve) => {
          app.close(() => resolve());
          app.closeAllConnections();
        }),
    );
    const address = app.address();
    assert.ok(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    const resp = await fetch(base + '/status.json');
    assert.equal(resp.status, isPrivate ? 401 : 200);
    assert.equal(((await resp.json()) as { releases?: unknown }).releases, undefined);
    if (isPrivate) privateBase = base;
  }
  assert.equal(reads, 0);
  const headers = { authorization: 'Bearer ' + password };
  const status = (await (await fetch(privateBase + '/status.json', { headers })).json()) as { releases: ReleaseStatus };
  assert.equal(status.releases.rows[0].version, version);
  assert.equal(status.releases.rows[0].state, 'preparing');
  const html = await (await fetch(privateBase + '/status', { headers })).text();
  assert.match(html, /<h2>Releases<\/h2>/);
  assert.match(html, /1\.0\.0-rc\.10/);
  assert.equal(reads, 4);
  assert.doesNotMatch(html, /forge-token|status-secret/);
});
