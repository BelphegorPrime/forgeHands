import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { commitReleaseTag } from '../../src/release/commit-tag.ts';
import { proposeDeploymentDraft } from '../../src/release/deployment-draft.ts';
import { createApp } from '../../src/server/app.ts';
import { DeliveryStore } from '../../src/store/deliveries.ts';
import { signPayload } from '../../src/webhook/security.ts';
import { validateRcRolloutDispatch } from '../../tools/rc-confirm-rollout.ts';
import { forgejoDeploymentDraft } from '../../tools/rc-deployment-forgejo.ts';
import { gitDeploymentDraft } from '../../tools/rc-deployment-git.ts';
import { pipelineGitTags } from '../../tools/rc-git-tags.ts';
import { verifyPublishedRcImage } from '../../tools/rc-image-check.ts';
import { checkReleaseMerge } from '../../tools/rc-merge-check.ts';
import { runDeploymentStep } from '../../tools/rc-propose-deployment.ts';
import { parseRolloutOutcome } from '../../tools/rc-rollout-ticket.ts';
import { build, quiet } from '../helpers/direct.ts';
import { recordThrough } from '../helpers/record-forge.ts';

test('a signed release request binds the exact merge, artifact, deployment draft and ticket feedback', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'release-proposal-pipeline-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const bare = join(root, 'forge.git');
  const work = join(root, 'worker');
  mkdirSync(work);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(root, 'init', '--bare', '-q', bare);
  git(work, 'init', '-q', '--initial-branch=master');
  git(work, 'config', 'user.name', 'Fixture');
  git(work, 'config', 'user.email', 'fixture@example.com');
  git(work, 'remote', 'add', 'origin', bare);
  const names = ['package.json', 'package-lock.json', 'openapi.yaml', 'CHANGELOG.md'];
  for (const name of names) writeFileSync(join(work, name), readFileSync(new URL('../../' + name, import.meta.url)));
  const packageVersion = JSON.parse(readFileSync(join(work, 'package.json'), 'utf8')).version;
  git(work, 'add', '.');
  git(work, 'commit', '-qm', 'previous release');
  const baseline = git(work, 'rev-parse', 'HEAD');
  git(work, 'tag', 'v' + packageVersion);
  writeFileSync(join(work, 'feature.ts'), 'export const feature = true;\n');
  git(work, 'add', 'feature.ts');
  git(work, 'commit', '-qm', 'feat: add a feature');
  const source = git(work, 'rev-parse', 'HEAD');
  git(work, 'push', '-q', '--tags', 'origin', 'master');

  const repo = 'marcel/forgehands';
  let posts = 0;
  let dispatches = 0;
  let runProposal: (date: string, issue?: number, comment?: number) => Promise<Record<string, string | number>>;
  let proposalOpen = true;
  let observed: Record<string, unknown> | null = null;
  let error: unknown;
  const forge = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, 'token fixture');
      if (req.method === 'GET' && req.url === '/api/v1/repos/' + repo) {
        return res.end(JSON.stringify({ default_branch: 'master' }));
      }
      if (
        req.method === 'POST' &&
        req.url === '/api/v1/repos/' + repo + '/actions/workflows/rc-proposal.yaml/dispatches'
      ) {
        dispatches++;
        let text = '';
        for await (const chunk of req) text += String(chunk);
        const request = JSON.parse(text);
        assert.equal(request.ref, 'master');
        assert.equal(request.inputs.requested_by, 'release-operator');
        if (dispatches === 1) {
          assert.equal(request.inputs.issue, '12');
          assert.equal(request.inputs.comment_id, '51');
          assert.equal((await runProposal(request.inputs.requested_at)).status, 'opened');
        } else {
          assert.equal(dispatches, 2);
          assert.equal(request.inputs.issue, '13');
          assert.equal(request.inputs.comment_id, '52');
          assert.deepEqual(await runProposal(request.inputs.requested_at, 13, 52), {
            status: 'blocked',
            reason: 'release_proposal_already_open',
          });
        }
        return res.writeHead(204).end();
      }
      if (req.method === 'GET') {
        assert.equal(req.url, '/api/v1/repos/' + repo + '/pulls?state=open&limit=100');
        return res.end(JSON.stringify(proposalOpen && observed ? [observed] : []));
      }
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/api/v1/repos/' + repo + '/pulls');
      posts++;
      let data = '';
      for await (const chunk of req) data += String(chunk);
      const input = JSON.parse(data);
      assert.match(input.title, /^WIP: chore: release v/);
      assert.equal(input.base, 'master');
      assert.match(input.body, new RegExp('issue #12, comment 51; source ' + source));
      observed = {
        number: 8,
        body: input.body,
        head: { ref: input.head, sha: git(bare, 'rev-parse', 'refs/heads/' + input.head) },
        base: { ref: input.base },
      };
      return res.end(JSON.stringify(observed));
    } catch (caught) {
      error = caught;
      return res.writeHead(500).end();
    }
  });
  const ready = once(forge, 'listening');
  forge.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve) => forge.close(() => resolve())));
  await ready;
  const addr = forge.address();
  assert.ok(addr && typeof addr !== 'string');
  const primary = 'http://127.0.0.1:' + addr.port;
  const script = new URL('../../tools/rc-open-proposal.ts', import.meta.url).href;
  runProposal = async (date: string, issue = 12, comment = 51) => {
    const source = `import { openProposal } from ${JSON.stringify(script)};
      try { console.log(JSON.stringify(await openProposal(process.argv.slice(1), ${JSON.stringify({ primary, repository: repo, origin: bare })}))); }
      catch (error) { console.log(JSON.stringify({ status: 'blocked', reason: error.message })); }`;
    const child = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', source, String(issue), String(comment), 'release-operator', date],
      {
        cwd: work,
        timeout: 20_000,
        env: {
          ...process.env,
          RC_PROPOSAL_TOKEN: 'fixture',
          FORGEJO_SERVER_URL: primary,
          FORGEJO_REPOSITORY: repo,
        },
      },
    );
    assert.ifError(error);
    return JSON.parse(child.stdout);
  };
  assert.deepEqual(await runProposal(new Date(Date.now() - 3_600_000).toISOString()), {
    status: 'blocked',
    reason: 'invalid_or_stale_proposal_request',
  });
  assert.equal(posts, 0);

  const date = new Date(Date.now() - 1000).toISOString();
  const { config, dispatcher, jobs } = await build({
    FORGE_URL: primary,
    FORGE_TOKEN: 'fixture',
    ALLOWED_REPOS: repo,
    ALLOWED_SENDERS: 'release-operator',
    HUMAN_LOGIN: 'release-operator',
    RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
    FORGEJO_RELEASE_COMMAND_RECORD: '1',
    FORGEJO_RELEASE_PROPOSAL_FROM: new Date(Date.now() - 60_000).toISOString(),
  });
  let stopPreviousBridge: (() => Promise<void>) | undefined;
  const createBridge = async () => {
    await stopPreviousBridge?.();
    const store = new DeliveryStore(join(root, 'deliveries.json'));
    await store.load();
    const bridge = createApp(config, store, fetch, quiet, dispatcher);
    const started = once(bridge, 'listening');
    bridge.listen(0, '127.0.0.1');
    const stopBridge = () =>
      new Promise<void>((resolve) => (bridge.listening ? bridge.close(() => resolve()) : resolve()));
    stopPreviousBridge = stopBridge;
    t.after(stopBridge);
    await started;
    const port = bridge.address();
    assert.ok(port && typeof port !== 'string');
    return async (delivery: string, signed: boolean, issue = 12, comment = 51) => {
      const body = Buffer.from(
        JSON.stringify({
          action: 'created',
          repository: { full_name: repo },
          issue: { number: issue, state: 'open' },
          sender: { login: 'release-operator' },
          comment: { id: comment, created_at: date, body: '/forgehands release', user: { login: 'release-operator' } },
        }),
      );
      const res = await fetch('http://127.0.0.1:' + port.port + '/webhooks/forgejo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forgejo-event': 'issue_comment',
          'x-forgejo-delivery': delivery,
          'x-forgejo-signature': signed ? signPayload(config.forgejoSecret, body) : 'invalid',
        },
        body,
      });
      return { statusCode: res.status, ...((await res.json()) as { status?: string }) };
    };
  };
  const submit = await createBridge();
  assert.equal((await submit('invalid', false)).statusCode, 401);
  assert.equal(dispatches, 0);
  assert.equal((await submit('first', true)).status, 'proposal_dispatched');
  const restart = await createBridge();
  assert.equal((await restart('second', true)).status, 'duplicate');
  assert.equal(dispatches, 1);
  assert.equal(posts, 1);
  assert.deepEqual(jobs.list(), []);
  assert.ok(observed);
  const remotePr = observed as unknown as { head: { ref: string; sha: string }; number: number; body: string };
  const { ref, sha } = remotePr.head;
  const proposalBody = remotePr.body;
  assert.ok(
    proposalBody.includes(
      '[Release commit range](' + primary + '/' + repo + '/compare/' + baseline + '...' + source + ')',
    ),
  );
  assert.ok(proposalBody.includes('Exact proposal head: `' + sha + '`'));
  assert.match(proposalBody, /- \[ \] Reconcile the changelog/);
  assert.match(proposalBody, /breaking changes.*upgrade guidance/i);
  assert.match(proposalBody, /package\.json.*package-lock\.json.*openapi\.yaml/);
  assert.match(proposalBody, /separate operator approval/);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/master'), source);
  assert.equal(git(bare, 'tag', '--list'), 'v' + packageVersion);
  assert.deepEqual(git(bare, 'diff', '--name-only', source, sha).split('\n').sort(), names.sort());
  git(work, 'checkout', '-q', '--detach', source);
  assert.deepEqual(await runProposal(date), { status: 'already_open', pullRequest: 8, branch: ref });

  // A fresh signed request after application restart also dispatches, but a
  // separate proposal process must respect the open PR stored by the forge.
  assert.equal((await restart('competing', true, 13, 52)).status, 'proposal_dispatched');
  assert.equal(dispatches, 2);
  assert.equal(posts, 1);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/' + ref), sha);
  assert.deepEqual(jobs.list(), []);

  // The protected runner gets the actual reviewed head from Forgejo. Model a
  // distinct two-parent human merge so a tag on the PR head is observably wrong.
  const version = ref.slice('release/rc/'.length);
  const tag = 'v' + version;
  const mergeSha = git(work, 'commit-tree', sha + '^{tree}', '-p', source, '-p', sha, '-m', 'Merge reviewed RC');
  git(work, 'push', '-q', 'origin', mergeSha + ':refs/heads/master');
  assert.notEqual(mergeSha, sha);
  assert.equal(git(work, 'rev-parse', mergeSha + '^2'), sha);
  git(work, 'fetch', '-q', 'origin', 'master:refs/remotes/origin/master');
  // After merge, the old PR no longer appears in the list. Until that
  // candidate is tagged, the published baseline and pinned master version
  // disagree, so a fresh process still cannot start another release.
  proposalOpen = false;
  git(work, 'checkout', '-q', '--detach', mergeSha);
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          fileURLToPath(new URL('../../tools/rc-proposal-files.ts', import.meta.url)),
          mergeSha,
          baseline,
          'v' + packageVersion,
        ],
        { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ),
    (error: { stdout?: string }) => JSON.parse(error.stdout ?? '{}').reason === 'unsupported_or_stale_version_file',
  );
  assert.equal((await runProposal(date, 13, 52)).status, 'blocked');
  assert.equal(posts, 1);
  assert.equal(git(bare, 'tag', '--list'), 'v' + packageVersion);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/' + ref), sha);
  git(work, 'checkout', '-q', '--detach', sha); // Do not accidentally tag the worktree HEAD.

  const primaryForge = 'https://git.szb.marcel.codes';
  const forgeApi = '/api/v1/repos/' + repo + '/';
  const mirrorApi = '/repos/BelphegorPrime/ForgeHands/actions/';
  let forgeCheckState = 'success';
  let armCheck = { conclusion: 'success', head_sha: mergeSha };
  const mergeChecks =
    (expected: {
      merge: string;
      head: string;
      branch: string;
      number: number;
      forge: () => string;
      arm: () => { conclusion: string; head_sha: string };
    }): typeof fetch =>
    async (target, options) => {
      const url = new URL(String(target));
      assert.equal(options?.redirect, 'error');
      if (url.origin === primaryForge) {
        assert.equal(new Headers(options?.headers).get('authorization'), 'token fixture');
        if (url.pathname === forgeApi + 'pulls/' + expected.number) {
          return Response.json({
            number: expected.number,
            merged: true,
            merge_commit_sha: expected.merge,
            head: { ref: expected.branch, sha: expected.head, repo: { full_name: repo } },
            base: { ref: 'master', repo: { full_name: repo } },
          });
        }
        assert.equal(url.pathname, forgeApi + 'commits/' + expected.merge + '/status');
        return Response.json({
          sha: expected.merge,
          state: expected.forge(),
          total_count: 2,
          statuses: ['ci / lint (push)', 'ci / test (push)'].map((context) => ({
            context,
            status: expected.forge(),
          })),
        });
      }
      assert.equal(url.origin, 'https://api.github.com');
      assert.equal(new Headers(options?.headers).has('authorization'), false);
      if (url.pathname === mirrorApi + 'workflows/ghcr.yml/runs') {
        assert.equal(url.searchParams.get('head_sha'), expected.merge);
        assert.equal(url.searchParams.get('event'), 'push');
        assert.equal(url.searchParams.get('branch'), 'master');
        return Response.json({
          total_count: 1,
          workflow_runs: [
            {
              id: 100,
              run_attempt: 2,
              head_sha: expected.merge,
              head_branch: 'master',
              event: 'push',
              status: 'completed',
              conclusion: 'success',
            },
          ],
        });
      }
      assert.equal(url.pathname, mirrorApi + 'runs/100/attempts/2/jobs');
      return Response.json({
        total_count: 4,
        jobs: ['Test', 'Build image once', 'Isolated Forgejo E2E (amd64)', 'Isolated Forgejo E2E (arm64)'].map(
          (name) => ({
            name,
            status: 'completed',
            ...(name.endsWith('(arm64)') ? expected.arm() : { conclusion: 'success', head_sha: expected.merge }),
          }),
        ),
      });
    };
  const send = mergeChecks({
    merge: mergeSha,
    head: sha,
    branch: ref,
    number: remotePr.number,
    forge: () => forgeCheckState,
    arm: () => armCheck,
  });
  const verify = (approvedSha: string) =>
    checkReleaseMerge([String(remotePr.number), approvedSha], {
      cwd: work,
      env: { FORGEJO_SERVER_URL: primaryForge, FORGEJO_REPOSITORY: repo, FORGEJO_TOKEN: 'fixture' },
      send,
    });
  const tags = pipelineGitTags(work, repo);
  await assert.rejects(verify(sha), /merge_not_verified/);
  forgeCheckState = 'failure';
  await assert.rejects(verify(mergeSha), /forgejo_merge_ci_not_green/);
  forgeCheckState = 'success';
  armCheck = { conclusion: 'skipped', head_sha: mergeSha };
  assert.equal((await commitReleaseTag(await verify(mergeSha), tags)).status, 'blocked');
  armCheck = { conclusion: 'success', head_sha: sha };
  assert.equal((await commitReleaseTag(await verify(mergeSha), tags)).status, 'blocked');
  assert.equal(git(bare, 'tag', '--list'), 'v' + packageVersion);

  armCheck = { conclusion: 'success', head_sha: mergeSha };
  assert.equal((await commitReleaseTag(await verify(mergeSha), tags)).status, 'tagged');
  assert.equal((await commitReleaseTag(await verify(mergeSha), pipelineGitTags(work, repo))).status, 'already_tagged');
  assert.equal(git(bare, 'rev-parse', 'refs/tags/' + tag), mergeSha);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/master'), mergeSha);

  const hash = (json: string) => 'sha256:' + createHash('sha256').update(json).digest('hex');
  const registry = new Map<string, string>();
  const manifests = ['amd64', 'arm64'].map((architecture) => {
    const config = JSON.stringify({
      architecture,
      os: 'linux',
      config: {
        Labels: {
          'org.opencontainers.image.revision': mergeSha,
          'org.opencontainers.image.version': version,
        },
      },
    });
    registry.set('/blobs/' + hash(config), config);
    const manifest = JSON.stringify({ config: { digest: hash(config) } });
    registry.set('/manifests/' + hash(manifest), manifest);
    return { platform: { os: 'linux', architecture }, digest: hash(manifest) };
  });
  const index = JSON.stringify({ manifests });
  registry.set('/manifests/' + version, index);
  const sendRegistry: typeof fetch = async (target) => {
    const url = new URL(String(target));
    assert.equal(url.origin, 'https://ghcr.io');
    const path = url.pathname;
    if (path === '/token') return Response.json({ token: 'fixture' });
    const data = registry.get(path.replace('/v2/belphegorprime/forgehands', ''));
    assert.ok(data);
    return new Response(data, { headers: { 'docker-content-digest': hash(data) } });
  };
  const published = await verifyPublishedRcImage(tag, mergeSha, sendRegistry);
  assert.equal(published.digest, hash(index));

  // Exercise the real record and rollout entry points on the tag produced above,
  // not a separately hand-seeded Git identity or a forged green result.
  let receipt: Record<string, unknown> | undefined;
  let creates = 0;
  let feedbackPosts = 0;
  let closes = 0;
  let issueState = 'open';
  const issuePath = forgeApi + 'issues/12';
  const issueWriter = { id: 8, login: 'release-feedback' };
  const author = { id: 1, login: 'release-operator' };
  const comments = [{ id: 51, body: '/forgehands release', user: author }];
  const sendRollout: typeof fetch = async (target, options) => {
    const url = new URL(String(target));
    if (url.origin === 'https://ghcr.io') {
      assert.notEqual(new Headers(options?.headers).get('authorization'), 'token fixture');
      return sendRegistry(target, options);
    }
    assert.equal(url.origin, primaryForge);
    const authorization = new Headers(options?.headers).get('authorization');
    if (url.pathname === '/api/v1/user' || url.pathname.startsWith(forgeApi + 'issues/')) {
      assert.equal(authorization, 'token feedback-fixture');
      if (url.pathname === '/api/v1/user') return Response.json(issueWriter);
      if (url.pathname === issuePath) {
        if (options?.method === 'PATCH') {
          assert.deepEqual(JSON.parse(String(options.body)), { state: 'closed' });
          assert.equal(++closes, 1);
          issueState = 'closed';
          throw new Error('injected lost response after closing');
        }
        assert.equal(options?.method, 'GET');
        return Response.json({ number: 12, state: issueState });
      }
      assert.equal(url.pathname, issuePath + '/comments');
      if (options?.method === 'POST') {
        feedbackPosts += 1;
        const { body } = JSON.parse(String(options.body));
        comments.push({ id: 70 + feedbackPosts, body, user: issueWriter });
        throw new Error('injected lost response after posting');
      }
      assert.equal(options?.method, 'GET');
      return Response.json(comments);
    }
    assert.equal(authorization, 'token fixture');
    if (options?.method === 'POST') {
      assert.equal(url.pathname, forgeApi + 'releases');
      assert.equal(++creates, 1);
      receipt = { ...JSON.parse(String(options.body)), id: 5 };
      return Response.json(receipt, { status: 201 });
    }
    assert.equal(url.pathname, forgeApi + 'releases/tags/' + tag);
    return receipt ? Response.json(receipt) : new Response(null, { status: 404 });
  };
  const env = {
    FORGEJO_SERVER_URL: primaryForge,
    FORGEJO_REPOSITORY: repo,
    FORGEJO_TOKEN: 'fixture',
    RC_WORKFLOW_REF: 'refs/heads/master',
    RC_WORKFLOW_ACTOR: 'release-operator',
    RC_PUBLISH_APPROVER: 'release-operator',
    RC_WORKFLOW_SHA: mergeSha,
    RC_ROLLOUT_RUN_ID: '42',
    RC_ROLLOUT_EVENT: 'workflow_dispatch',
  };
  const attest = (digest: string) => validateRcRolloutDispatch([tag, mergeSha, digest], env, work, sendRollout);
  git(work, 'fetch', '-q', '--tags', 'origin');
  git(work, 'checkout', '-q', '--detach', mergeSha);
  await assert.rejects(attest(published.digest), { message: 'verified_rc_receipt_required' });
  const recordInput = {
    api: new URL(forgeApi, primaryForge),
    token: 'fixture',
    tag,
    commitSha: mergeSha,
    image: published.image,
    digest: published.digest,
  };
  const exactReceipt = await recordThrough(recordInput, sendRollout);
  assert.equal(exactReceipt.status, 'recorded');
  assert.equal((await recordThrough(recordInput, sendRollout)).status, 'already_recorded');
  const deployWork = join(root, 'infra-work');
  const deployBare = join(root, 'infra.git');
  const deployRepo = 'fixture/infrastructure';
  const deployRef = 'deploy/release/' + tag;
  const deployFile = 'compose.yaml';
  const oldPin = published.image + ':old';
  const oldCompose = 'services:\n  app:\n    image: ' + oldPin + '\n';
  mkdirSync(deployWork);
  git(root, 'init', '--bare', '-q', deployBare);
  git(deployWork, 'init', '-q', '--initial-branch=main');
  writeFileSync(join(deployWork, deployFile), oldCompose);
  writeFileSync(join(deployWork, 'unrelated.txt'), 'unchanged');
  git(deployWork, 'add', '.');
  git(
    deployWork,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'deployment base',
  );
  git(deployWork, 'push', '-q', deployBare, 'main');
  const deployBase = git(deployBare, 'rev-parse', 'refs/heads/main');
  let deploymentPull: Record<string, unknown> | undefined;
  let deployWrites = 0;
  let deployCalls = 0;
  const sendDeploy: typeof fetch = async (target, options) => {
    deployCalls += 1;
    const url = new URL(String(target));
    assert.equal(url.origin, primaryForge);
    assert.equal(options?.redirect, 'error');
    assert.equal(new Headers(options?.headers).get('authorization'), 'token deploy-fixture');
    if (url.pathname === '/api/v1/repos/' + deployRepo + '/branches/main') {
      assert.equal(options?.method, 'GET');
      return Response.json({ name: 'main', commit: { id: deployBase } });
    }
    assert.equal(url.pathname, '/api/v1/repos/' + deployRepo + '/pulls');
    if (options?.method === 'POST') {
      assert.equal(++deployWrites, 1);
      const input = JSON.parse(String(options.body));
      assert.equal(input.head, deployRef);
      assert.equal(input.base, 'main');
      assert.match(input.title, /^WIP: /);
      assert.ok(input.body.includes(mergeSha));
      assert.ok(input.body.includes(published.digest));
      assert.ok(input.body.includes(primaryForge + '/marcel/forgeHands/issues/12'));
      assert.match(input.body, new RegExp('/src/commit/' + mergeSha + '/CHANGELOG[.]md#L[1-9][0-9]*'));
      deploymentPull = {
        number: 14,
        title: input.title,
        body: input.body,
        state: 'open',
        draft: true,
        head: {
          ref: deployRef,
          sha: git(deployBare, 'rev-parse', 'refs/heads/' + deployRef),
          repo: { full_name: deployRepo },
        },
        base: { ref: 'main', repo: { full_name: deployRepo } },
      };
      throw new Error('injected lost response after draft creation');
    }
    assert.equal(options?.method, 'GET');
    assert.equal(url.searchParams.get('head'), deployRef);
    assert.equal(url.searchParams.get('base'), 'main');
    return Response.json(deploymentPull ? [deploymentPull] : [], {
      headers: { 'x-total-count': deploymentPull ? '1' : '0' },
    });
  };
  const submitDeployment: NonNullable<Parameters<typeof runDeploymentStep>[1]> = async (entry, policy, token) => {
    const evidence = gitDeploymentDraft({ repository: deployRepo, base: 'main', testLocalRemote: deployBare });
    try {
      return await proposeDeploymentDraft(
        entry,
        policy,
        forgejoDeploymentDraft(
          {
            repository: deployRepo,
            git: evidence,
            token,
          },
          sendDeploy,
        ),
      );
    } finally {
      evidence.close();
    }
  };
  const deployEnv = {
    ...env,
    RC_DEPLOYMENT_DRAFT: '1',
    RC_DEPLOYMENT_REPOSITORY: deployRepo,
    RC_DEPLOYMENT_BASE: 'main',
    RC_DEPLOYMENT_FILE: deployFile,
    RC_DEPLOYMENT_PREVIOUS_PIN: oldPin,
    RC_DEPLOYMENT_TOKEN: 'deploy-fixture',
    RC_CONFIRMED_TAG: tag,
    RC_CONFIRMED_MERGE: mergeSha,
    RC_VERIFIED_RELEASE_RECEIPT: JSON.stringify(exactReceipt),
  };
  assert.deepEqual(await runDeploymentStep({ ...deployEnv, RC_DEPLOYMENT_DRAFT: '0' }, submitDeployment), {
    status: 'disabled',
  });
  assert.deepEqual(await runDeploymentStep({ ...deployEnv, RC_CONFIRMED_MERGE: sha }, submitDeployment), {
    status: 'blocked',
    reason: 'invalid_deployment_release_receipt',
  });
  assert.equal(deployCalls, 0);
  const draft = { status: 'already_open', pullRequest: 14, branch: deployRef };
  assert.deepEqual(await runDeploymentStep(deployEnv, submitDeployment, (...args) => git(work, ...args)), draft);
  assert.deepEqual(await runDeploymentStep(deployEnv, submitDeployment, (...args) => git(work, ...args)), draft);
  assert.equal(deployWrites, 1);
  assert.equal(git(deployBare, 'rev-parse', 'refs/heads/main'), deployBase);
  assert.equal(git(deployBare, 'diff', '--name-only', deployBase, deployRef), deployFile);
  assert.equal(
    git(deployBare, 'show', deployRef + ':' + deployFile),
    oldCompose.replace(oldPin, published.image + '@' + published.digest).trim(),
  );

  await assert.rejects(attest(hash('other-image')), { message: 'deployed_image_does_not_match_rc' });
  const confirmed = await attest(published.digest);
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.ticketUpdate?.proposalCommit, sha);
  assert.equal(confirmed.ticketUpdate?.issueUrl, primaryForge + '/' + repo + '/issues/12');
  assert.ok(confirmed.ticketUpdate?.comment.includes(mergeSha));
  assert.ok(confirmed.ticketUpdate?.comment.includes(published.digest));
  assert.equal(creates, 1);
  assert.throws(() => parseRolloutOutcome('true', 'cleanup'), /invalid_rollout_outcome/);
  assert.throws(() => parseRolloutOutcome('false', '@someone'), /invalid_rollout_outcome/);
  assert.equal(feedbackPosts, 0);
  assert.equal(closes, 0);

  const feedbackEnv = {
    ...env,
    RC_TICKET_FEEDBACK: '1',
    RC_TICKET_FEEDBACK_TOKEN: 'feedback-fixture',
    RC_FEEDBACK_ISSUE: '12',
  };
  const report = (config = feedbackEnv, outcome = parseRolloutOutcome('true', undefined)) =>
    validateRcRolloutDispatch([tag, mergeSha, published.digest], config, work, sendRollout, outcome);
  await assert.rejects(report({ ...feedbackEnv, RC_FEEDBACK_ISSUE: '15' }), /rollout_ticket_not_authorized/);
  comments.push({ id: 52, body: '/forgehands release', user: author });
  await assert.rejects(report(), /release_ticket_command_not_verified/);
  comments.pop();
  assert.equal(feedbackPosts, 0);

  const failed = parseRolloutOutcome('false', 'normal-delivery,cleanup');
  assert.equal((await report(feedbackEnv, failed)).status, 'failed');
  assert.equal((await report(feedbackEnv, failed)).ticketStatus, 'failure_recorded');
  assert.equal(issueState, 'open');
  assert.equal(feedbackPosts, 1);
  assert.match(comments.at(-1)?.body ?? '', /Failed checks: normal-delivery, cleanup/);
  assert.equal(closes, 0);

  // The actual RC this test proposed and tagged has green image-build CI but
  // a recorded rollout failure. Use a valid Stable PR from that exact tree.
  const stableVersion = version.split('-rc.')[0];
  const stableTag = 'v' + stableVersion;
  for (const name of names) {
    const path = join(work, name);
    const original = readFileSync(path, 'utf8');
    const changed =
      name === 'CHANGELOG.md'
        ? '## ' + stableVersion + ' - Stable promotion\n\n' + original
        : original.replaceAll(version, stableVersion);
    writeFileSync(path, changed);
  }
  git(work, 'commit', '-qam', 'Stable proposal from tested RC tree');
  const stableSha = git(work, 'rev-parse', 'HEAD');
  git(work, 'update-ref', 'refs/remotes/origin/master', stableSha);
  const stableChecks = mergeChecks({
    merge: stableSha,
    head: stableSha,
    branch: 'release/stable/' + stableVersion,
    number: 16,
    forge: () => 'success',
    arm: () => ({ conclusion: 'success', head_sha: stableSha }),
  });
  let confirmationReads = 0;
  const stableGate = await checkReleaseMerge(['16', stableSha], {
    cwd: work,
    env,
    send: async (target, options) => {
      const url = new URL(String(target));
      if (url.origin === 'https://ghcr.io' || url.pathname === forgeApi + 'releases/tags/' + tag)
        return sendRollout(target, options);
      if (url.origin === primaryForge && url.pathname === forgeApi + 'actions/runs/42') {
        confirmationReads++;
        assert.equal(new Headers(options?.headers).get('authorization'), 'token fixture');
        const now = Date.now();
        return Response.json({
          id: 42,
          repository: { full_name: repo, id: 7 },
          trigger_user: author,
          title: 'Confirm RC rollout ' + tag + ' ' + mergeSha + ' ' + published.digest,
          prettyref: 'master',
          commit_sha: stableSha,
          workflow_id: 'rc-confirm-rollout.yaml',
          event: 'workflow_dispatch',
          trigger_event: 'workflow_dispatch',
          is_ref_deleted: false,
          is_fork_pull_request: false,
          status: 'failure',
          created: new Date(now - 20_000).toISOString(),
          stopped: new Date(now - 10_000).toISOString(),
          updated: new Date(now - 1_000).toISOString(),
        });
      }
      return stableChecks(target, options);
    },
  });
  assert.equal(confirmationReads, 1);
  assert.deepEqual(stableGate, { status: 'blocked', reason: 'stable_post_rollout_e2e_missing' });
  assert.deepEqual(await commitReleaseTag(stableGate, tags), { status: 'blocked', reason: 'release_gate_closed' });
  assert.equal(git(bare, 'tag', '--list', stableTag), '');
  assert.equal(git(bare, 'rev-parse', 'refs/tags/' + tag), mergeSha);
  git(work, 'update-ref', 'refs/remotes/origin/master', mergeSha);
  git(work, 'checkout', '-q', '--detach', mergeSha);

  const forgedMarker = (comments.at(-1)?.body ?? '').replace(':failed:normal-delivery:cleanup', ':passed');
  comments.push({ id: 60, body: forgedMarker, user: author });
  assert.equal((await report()).ticketStatus, 'closed');
  assert.equal((await report()).ticketStatus, 'already_closed');
  assert.equal((await report(feedbackEnv, failed)).ticketStatus, 'already_closed');
  assert.equal(issueState, 'closed');
  assert.equal(closes, 1);
  assert.equal(feedbackPosts, 2);
});
