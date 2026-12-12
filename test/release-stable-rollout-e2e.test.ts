import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkReleaseMerge } from '../tools/rc-merge-check.ts';

const rcVersion = '1.2.3-rc.2';
const stableVersion = '1.2.3';
const repo = { full_name: 'marcel/forgeHands' };
const image = 'ghcr.io/belphegorprime/forgehands';
const id = 'b'.repeat(64);
const hash = (body: string) => 'sha256:' + createHash('sha256').update(body).digest('hex');
type Mode = 'stale_run' | 'restart' | 'wrong_index' | 'wrong_platform' | 'missing_scenario' | 'failed_cleanup';
const env = {
  FORGEJO_SERVER_URL: 'https://git.szb.marcel.codes',
  FORGEJO_REPOSITORY: repo.full_name,
  FORGEJO_TOKEN: 'local-fixture',
};

function setup(t: { after: (fn: () => void) => void }) {
  const cwd = mkdtempSync(join(tmpdir(), 'stable-rollout-e2e-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const write = (file: string, value: string) => writeFileSync(join(cwd, file), value);
  const versions = (version: string) => {
    write('package.json', JSON.stringify({ version }));
    write('package-lock.json', JSON.stringify({ version, packages: { '': { version } } }));
    write('openapi.yaml', 'openapi: 3.2.0\ninfo:\n  version: ' + version + '\n');
    write('CHANGELOG.md', '## ' + version + '\n\n- Release notes.\n');
  };
  git('init', '-q', '--initial-branch=master');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  versions(rcVersion);
  git('add', '.');
  git('commit', '-qm', 'published RC');
  const rc = git('rev-parse', 'HEAD');
  git('tag', 'v' + rcVersion, rc);
  versions(stableVersion);
  git('commit', '-qam', 'stable release proposal');
  const stable = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/master', stable);

  const resources = new Map<string, () => Response>();
  const entries = [];
  const configs = new Map<string, string>();
  for (const architecture of ['amd64', 'arm64']) {
    const config = JSON.stringify({
      architecture,
      os: 'linux',
      config: { Labels: { 'org.opencontainers.image.revision': rc, 'org.opencontainers.image.version': rcVersion } },
    });
    const blob = hash(config);
    configs.set(architecture, blob);
    resources.set('/blobs/' + blob, () => new Response(config));
    const manifest = JSON.stringify({ config: { digest: blob } });
    const digest = hash(manifest);
    resources.set('/manifests/' + digest, () => new Response(manifest));
    entries.push({ digest, platform: { architecture, os: 'linux' } });
  }
  const index = JSON.stringify({ manifests: entries });
  const indexDigest = hash(index);
  resources.set(
    '/manifests/' + rcVersion,
    () => new Response(index, { headers: { 'docker-content-digest': indexDigest } }),
  );
  const jobs = ['Test', 'Build image once', 'Isolated Forgejo E2E (amd64)', 'Isolated Forgejo E2E (arm64)'];
  const send: typeof fetch = async (target) => {
    const { origin, pathname, searchParams } = new URL(String(target));
    if (origin === env.FORGEJO_SERVER_URL) {
      if (pathname.endsWith('/pulls/8'))
        return Response.json({
          number: 8,
          merged: true,
          merge_commit_sha: stable,
          head: { sha: stable, ref: 'release/stable/' + stableVersion, repo },
          base: { ref: 'master', repo },
        });
      if (pathname.endsWith('/commits/' + stable + '/status'))
        return Response.json({
          sha: stable,
          state: 'success',
          total_count: 2,
          statuses: ['ci / test (push)', 'ci / lint (push)'].map((context) => ({ context, status: 'success' })),
        });
      if (pathname.endsWith('/releases/tags/v' + rcVersion))
        return Response.json({
          tag_name: 'v' + rcVersion,
          prerelease: true,
          draft: false,
          body: 'Merge commit: ' + rc + '\nVerified image: ' + image + '@' + indexDigest,
          postRolloutE2e: { tag: 'v' + rcVersion, commitSha: rc, digest: indexDigest, runId: 'old', result: 'success' },
        });
    } else if (origin === 'https://api.github.com') {
      if (pathname.endsWith('/workflows/ghcr.yml/runs') && searchParams.get('head_sha') === stable)
        return Response.json({
          total_count: 1,
          workflow_runs: [
            {
              id: 5,
              run_attempt: 1,
              head_sha: stable,
              head_branch: 'master',
              event: 'push',
              status: 'completed',
              conclusion: 'success',
            },
          ],
        });
      if (pathname.endsWith('/runs/5/attempts/1/jobs'))
        return Response.json({
          total_count: jobs.length,
          jobs: jobs.map((name) => ({ name, head_sha: stable, status: 'completed', conclusion: 'success' })),
        });
    } else if (origin === 'https://ghcr.io') {
      if (pathname === '/token') return Response.json({ token: 'fixture' });
      const handler = resources.get(pathname.replace('/v2/belphegorprime/forgehands', ''));
      if (handler) return handler();
    }
    assert.fail('Unexpected request to ' + origin + pathname);
  };
  const makeHost = (architecture: 'amd64' | 'arm64', mode?: Mode) => {
    const started = Date.now() - 10_000;
    const calls: string[] = [];
    let reads = 0;
    const host = {
      async inspect() {
        calls.push('inspect');
        reads++;
        return {
          Id: id,
          Config: { Image: image + '@' + (mode === 'wrong_index' ? hash('other-image') : indexDigest) },
          State: {
            Running: true,
            Paused: false,
            Restarting: false,
            StartedAt: new Date(started + (mode === 'restart' && reads === 2 ? 10 : 0)).toISOString(),
          },
          Platform: 'linux',
          Image: configs.get(mode === 'wrong_platform' ? (architecture === 'amd64' ? 'arm64' : 'amd64') : architecture),
        };
      },
      async runSuite(target: { containerId: string; runId: string }) {
        calls.push('run');
        assert.equal(target.containerId, id);
        assert.notEqual(target.runId, 'old');
        const startedAt = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 3));
        return {
          containerId: target.containerId,
          id: mode === 'stale_run' ? 'old' : target.runId,
          startedAt,
          finishedAt: Date.now(),
          error: null,
          results: [
            { scenario: 'delivery', ok: true, cleanup: mode === 'failed_cleanup' ? 'failed' : 'ok' },
            ...(mode === 'missing_scenario' ? [] : [{ scenario: 'revert', ok: true, cleanup: 'ok' }]),
          ],
        };
      },
    };
    return { rollout: { architecture, scenarios: ['delivery', 'revert'], host }, calls };
  };
  const run = async (rollout?: ReturnType<typeof makeHost>['rollout']) => {
    try {
      return await checkReleaseMerge(['8', stable], { cwd, env, send, rollout });
    } finally {
      assert.equal(git('tag', '--list'), 'v' + rcVersion);
    }
  };
  return { run, makeHost, stable };
}

test('the stable merge check accepts a fresh rollout on the exact RC image on either architecture', async (t) => {
  const { run, makeHost, stable } = setup(t);
  for (const architecture of ['amd64', 'arm64'] as const) {
    const { rollout, calls } = makeHost(architecture);
    assert.deepEqual(await run(rollout), {
      status: 'verified',
      repository: 'marcel/forgehands',
      pullRequest: 8,
      tag: 'v' + stableVersion,
      commitSha: stable,
    });
    assert.deepEqual(calls, ['inspect', 'run', 'inspect']);
  }
});

test('the stable merge check never substitutes a published image or saved JSON for a fresh observation', async (t) => {
  const { run } = setup(t);
  assert.deepEqual(await run(), { status: 'blocked', reason: 'stable_post_rollout_e2e_missing' });
});

test('the stable merge check blocks a stale run, restart, other image or config, missing scenario and failed cleanup', async (t) => {
  const { run, makeHost } = setup(t);
  for (const mode of [
    'stale_run',
    'restart',
    'wrong_index',
    'wrong_platform',
    'missing_scenario',
    'failed_cleanup',
  ] as const) {
    const { rollout, calls } = makeHost('amd64', mode);
    assert.deepEqual(await run(rollout), { status: 'blocked', reason: 'stable_post_rollout_e2e_missing' }, mode);
    if (mode === 'wrong_index' || mode === 'wrong_platform') assert.deepEqual(calls, ['inspect'], mode);
  }
});
