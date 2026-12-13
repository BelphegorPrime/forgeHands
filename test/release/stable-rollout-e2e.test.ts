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
const id = 'b'.repeat(64);
const hash = (body: string) => 'sha256:' + createHash('sha256').update(body).digest('hex');
type AttestationMode =
  | 'valid'
  | 'stale'
  | 'digest'
  | 'actor'
  | 'sha'
  | 'branch'
  | 'workflow'
  | 'event'
  | 'skipped'
  | 'rerun'
  | 'changed';
type Mode = 'stale_run' | 'restart' | 'wrong_index' | 'wrong_platform' | 'missing_scenario' | 'failed_cleanup';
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
  const mock = (mode?: AttestationMode): typeof fetch => {
    let runReads = 0;
    const time = Date.now();
    const date = (delta: number) => new Date(time + delta).toISOString();
    return async (target) => {
      const { origin, pathname, searchParams } = new URL(String(target));
      if (origin === env.FORGEJO_SERVER_URL) {
        if (pathname.endsWith('/actions/runs/42')) {
          runReads++;
          return Response.json({
            id: 42,
            repository: { ...repo, id: 7 },
            trigger_user: { id: 8, login: mode === 'actor' ? 'other' : 'marcel' },
            title:
              'Confirm RC rollout v' + rcVersion + ' ' + rc + ' ' + (mode === 'digest' ? hash('other') : indexDigest),
            prettyref: mode === 'branch' ? 'work/feature' : 'master',
            commit_sha: mode === 'sha' ? rc : stable,
            workflow_id: mode === 'workflow' ? 'other.yaml' : 'rc-confirm-rollout.yaml',
            event: mode === 'event' ? 'push' : 'workflow_dispatch',
            trigger_event: 'workflow_dispatch',
            is_ref_deleted: false,
            is_fork_pull_request: false,
            status: 'success',
            created: date(mode === 'stale' ? -25 * 60 * 60 * 1000 : -20_000),
            stopped: date(-10_000),
            updated: date(mode === 'changed' && runReads === 2 ? -500 : -1000),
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
              attempt: mode === 'rerun' ? 2 : 1,
              status: mode === 'skipped' ? 'skipped' : 'success',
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
            postRolloutE2e: {
              tag: 'v' + rcVersion,
              commitSha: rc,
              digest: indexDigest,
              runId: 'old',
              result: 'success',
            },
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
  const run = async (rollout?: ReturnType<typeof makeHost>['rollout'], mode?: AttestationMode) => {
    try {
      return await checkReleaseMerge(['8', stable], {
        cwd,
        rollout,
        send: mock(mode),
        env: {
          ...env,
          RC_ROLLOUT_RUN_ID: mode ? '42' : undefined,
          RC_WORKFLOW_REF: 'refs/heads/master',
          RC_PUBLISH_APPROVER: 'marcel',
        },
      });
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
  return { run, makeHost, stable, rc, indexDigest, attest };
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

test('the authorized dispatch verifies the RC and Stable consumes the matching native confirmation', async (t) => {
  const { run, attest, stable, rc, indexDigest } = setup(t);
  assert.deepEqual(await attest(), {
    status: 'confirmed',
    kind: 'operator-attestation',
    runId: '42',
    tag: 'v' + rcVersion,
    commitSha: rc,
    digest: indexDigest,
  });
  assert.deepEqual(await run(undefined, 'valid'), {
    status: 'verified',
    repository: 'marcel/forgehands',
    pullRequest: 8,
    tag: 'v' + stableVersion,
    commitSha: stable,
  });
  await assert.rejects(attest('someone-else'), { message: 'rollout_confirmation_not_authorized' });
  await assert.rejects(attest('marcel', hash('different-image')), { message: 'deployed_image_does_not_match_rc' });
});

test('Stable rejects expired, mismatched, skipped, replayed and changing native confirmations', async (t) => {
  const { run } = setup(t);
  for (const mode of [
    'stale',
    'digest',
    'actor',
    'sha',
    'branch',
    'workflow',
    'event',
    'skipped',
    'rerun',
    'changed',
  ] as const) {
    assert.deepEqual(
      await run(undefined, mode),
      { status: 'blocked', reason: 'stable_post_rollout_e2e_missing' },
      mode,
    );
  }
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
