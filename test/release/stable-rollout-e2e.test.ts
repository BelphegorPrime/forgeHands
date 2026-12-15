import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validateRcRolloutDispatch } from '../../tools/rc-confirm-rollout.ts';
import { checkReleaseMerge } from '../../tools/rc-merge-check.ts';

const rcVersion = '1.2.3-rc.2';
const stableVersion = '1.2.3';
const repo = { full_name: 'marcel/forgeHands' };
const image = 'ghcr.io/belphegorprime/forgehands';
const hash = (body: string) => 'sha256:' + createHash('sha256').update(body).digest('hex');
const env = {
  FORGEJO_SERVER_URL: 'https://git.szb.marcel.codes',
  FORGEJO_REPOSITORY: repo.full_name,
  FORGEJO_TOKEN: 'local-fixture',
};

function setup(
  t: { after: (fn: () => void) => void },
  proposalMode?: 'valid' | 'duplicate' | 'wrong-source' | 'merge',
) {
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
  if (proposalMode) {
    versions('1.0.0-rc.1');
    git('add', '.');
    git('commit', '-qm', 'prior release');
    const source = git('rev-parse', 'HEAD');
    if (proposalMode === 'merge') git('switch', '-qc', 'proposed-rc');
    versions(rcVersion);
    const marker =
      'Release intent: issue #27, comment 923; source ' +
      (proposalMode === 'wrong-source' ? 'f'.repeat(40) : source) +
      '.';
    git(
      'commit',
      '-qa',
      '-m',
      'chore: release v' + rcVersion,
      '-m',
      proposalMode === 'duplicate' ? marker + '\n' + marker : marker,
    );
    if (proposalMode === 'merge') {
      git('switch', '-q', 'master');
      git('merge', '--no-ff', '-qm', 'Merge RC draft', 'proposed-rc');
    }
  } else {
    versions(rcVersion);
    git('add', '.');
    git('commit', '-qm', 'published RC');
  }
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
  const mock = (): typeof fetch => {
    const time = Date.now();
    const date = (delta: number) => new Date(time + delta).toISOString();
    return async (target) => {
      const { origin, pathname, searchParams } = new URL(String(target));
      if (origin === env.FORGEJO_SERVER_URL) {
        if (pathname.endsWith('/actions/runs/42')) {
          return Response.json({
            id: 42,
            repository: { ...repo, id: 7 },
            trigger_user: { id: 8, login: 'marcel' },
            title:
              'Confirm RC rollout v' + rcVersion + ' ' + rc + ' ' + indexDigest,
            prettyref: 'master',
            commit_sha: stable,
            workflow_id: 'rc-confirm-rollout.yaml',
            event: 'workflow_dispatch',
            trigger_event: 'workflow_dispatch',
            is_ref_deleted: false,
            is_fork_pull_request: false,
            status: 'success',
            created: date(-20_000),
            stopped: date(-10_000),
            updated: date(-1000),
          });
        }
        if (pathname.endsWith('/actions/runs/42/jobs'))
          return Response.json([
            {
              id: 1,
              repo_id: 7,
              run_id: 42,
              handle: 'confirm',
              name: 'Validate RC rollout confirmation',
              attempt: 1,
              status: 'success',
            },
          ]);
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
  };
  // The stable check reads the RC's publication only; no rollout observation or confirmation is an input (docs/decisions.md).
  const run = async () => {
    try {
      return await checkReleaseMerge(['8', stable], { cwd, send: mock(), env });
    } finally {
      assert.equal(git('tag', '--list'), 'v' + rcVersion);
    }
  };
  const attest = (actor = 'marcel', digest = indexDigest) =>
    validateRcRolloutDispatch(
      ['v' + rcVersion, rc, digest],
      {
        ...env,
        RC_WORKFLOW_REF: 'refs/heads/master',
        RC_WORKFLOW_ACTOR: actor,
        RC_PUBLISH_APPROVER: 'marcel',
        RC_WORKFLOW_SHA: stable,
        RC_ROLLOUT_RUN_ID: '42',
        RC_ROLLOUT_EVENT: 'workflow_dispatch',
      },
      cwd,
      mock(),
    );
  return { run, stable, rc, indexDigest, attest };
}

test('the stable merge check verifies the published RC without any rollout observation', async (t) => {
  const { run, stable } = setup(t);
  assert.deepEqual(await run(), {
    status: 'verified',
    repository: 'marcel/forgehands',
    pullRequest: 8,
    tag: 'v' + stableVersion,
    commitSha: stable,
  });
});

test('the authorized dispatch attests the RC, and the stable check does not wait for the attestation', async (t) => {
  const { run, attest, rc, indexDigest } = setup(t);
  assert.deepEqual(await attest(), {
    status: 'confirmed',
    kind: 'operator-attestation',
    runId: '42',
    tag: 'v' + rcVersion,
    commitSha: rc,
    digest: indexDigest,
  });
  assert.equal((await run()).status, 'verified');
  await assert.rejects(attest('someone-else'), { message: 'rollout_confirmation_not_authorized' });
  await assert.rejects(attest('marcel', hash('different-image')), { message: 'deployed_image_does_not_match_rc' });
});

test('the verified rollout proposes a manual ticket comment for both fast-forward and merge commits', async (t) => {
  for (const mode of ['valid', 'merge'] as const) {
    const { attest, rc, indexDigest } = setup(t, mode);
    const result = await attest();
    const update = result.ticketUpdate;
    assert.equal(result.status, 'confirmed');
    assert.equal(update?.issueUrl, 'https://git.szb.marcel.codes/' + repo.full_name + '/issues/27');
    assert.match(update?.comment ?? '', new RegExp(rc));
    assert.match(update?.comment ?? '', new RegExp(indexDigest));
    assert.match(update?.comment ?? '', /run ID: `42`/);
    if (mode === 'merge') assert.notEqual(update?.proposalCommit, rc);
    else assert.equal(update?.proposalCommit, rc);
  }
});

test('ambiguous or wrong-source Git evidence never proposes a ticket update', async (t) => {
  for (const mode of ['duplicate', 'wrong-source'] as const) {
    const { attest } = setup(t, mode);
    const result = await attest();
    assert.equal(result.status, 'confirmed');
    assert.equal(result.ticketUpdate, undefined);
  }
});
