import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { commitReleaseTag } from '../../src/release/commit-tag.ts';
import { assessReleaseMerge } from '../../src/release/merge-evidence.ts';
import { createApp } from '../../src/server/app.ts';
import { DeliveryStore } from '../../src/store/deliveries.ts';
import { signPayload } from '../../src/webhook/security.ts';
import { pipelineGitTags } from '../../tools/rc-git-tags.ts';
import { verifyPublishedRcImage } from '../../tools/rc-image-check.ts';
import { build, quiet } from '../helpers/direct.ts';

test('a signed release command opens one real Git proposal, checks a separately confirmed merge, and verifies the published image', async (t) => {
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

  const repo = 'fixture/project';
  let posts = 0;
  let dispatches = 0;
  let runProposal: (date: string) => Promise<Record<string, string | number>>;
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
        assert.equal(request.inputs.issue, '12');
        assert.equal(request.inputs.comment_id, '51');
        assert.equal(request.inputs.requested_by, 'release-operator');
        assert.equal((await runProposal(request.inputs.requested_at)).status, 'opened');
        return res.writeHead(204).end();
      }
      if (req.method === 'GET') {
        assert.equal(req.url, '/api/v1/repos/fixture/project/pulls?state=open&limit=100');
        return res.end(JSON.stringify(observed ? [observed] : []));
      }
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/api/v1/repos/fixture/project/pulls');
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
  runProposal = async (date: string) => {
    const source = `import { openProposal } from ${JSON.stringify(script)};
      try { console.log(JSON.stringify(await openProposal(process.argv.slice(1), ${JSON.stringify({ primary, repository: 'fixture/project', origin: bare })}))); }
      catch (error) { console.log(JSON.stringify({ status: 'blocked', reason: error.message })); }`;
    const child = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', source, '12', '51', 'release-operator', date],
      {
        cwd: work,
        timeout: 20_000,
        env: {
          ...process.env,
          RC_PROPOSAL_TOKEN: 'fixture',
          FORGEJO_SERVER_URL: primary,
          FORGEJO_REPOSITORY: 'fixture/project',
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
  const createBridge = async () => {
    const store = new DeliveryStore(join(root, 'deliveries.json'));
    await store.load();
    const bridge = createApp(config, store, fetch, quiet, dispatcher);
    const started = once(bridge, 'listening');
    bridge.listen(0, '127.0.0.1');
    t.after(() => new Promise<void>((resolve) => bridge.close(() => resolve())));
    await started;
    const port = bridge.address();
    assert.ok(port && typeof port !== 'string');
    return async (delivery: string, signed: boolean) => {
      const body = Buffer.from(
        JSON.stringify({
          action: 'created',
          repository: { full_name: repo },
          issue: { number: 12, state: 'open' },
          sender: { login: 'release-operator' },
          comment: { id: 51, created_at: date, body: '/forgehands release', user: { login: 'release-operator' } },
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

  // Simulate human fast-forward merge in the fixture; the proposal creator did not merge master.
  git(bare, 'update-ref', 'refs/heads/master', sha, source);
  const version = ref.slice('release/rc/'.length);
  const tag = 'v' + version;
  const proposal = { repository: repo, pullRequest: remotePr.number, headSha: sha, tag };
  const merge = { ...proposal, mergeSha: sha, merged: true, baseBranch: 'master' };
  const policy = {
    repository: repo,
    defaultBranch: 'master',
    tagPattern: 'v{version}',
    prerelease: 'rc',
    requiredChecks: [{ source: 'ci', name: 'image-e2e' }],
  };
  const checks = [{ ...policy.requiredChecks[0], commitSha: sha, conclusion: 'success' }];
  const gate = (confirmed: boolean, ci = checks) =>
    assessReleaseMerge(policy, proposal, merge, ci, { ...merge, confirmed });
  const tags = pipelineGitTags(work, repo);
  assert.equal((await commitReleaseTag(gate(false), tags)).status, 'blocked');
  assert.equal((await commitReleaseTag(gate(true, [{ ...checks[0], commitSha: source }]), tags)).status, 'blocked');
  assert.equal(git(bare, 'tag', '--list'), 'v' + packageVersion);
  assert.equal((await commitReleaseTag(gate(true), tags)).status, 'tagged');
  assert.equal((await commitReleaseTag(gate(true), pipelineGitTags(work, repo))).status, 'already_tagged');
  assert.equal(git(bare, 'rev-parse', 'refs/tags/' + tag), sha);

  const hash = (json: string) => 'sha256:' + createHash('sha256').update(json).digest('hex');
  const registry = new Map<string, string>();
  const manifests = ['amd64', 'arm64'].map((architecture) => {
    const config = JSON.stringify({
      architecture,
      os: 'linux',
      config: {
        Labels: {
          'org.opencontainers.image.revision': sha,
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
  const published = await verifyPublishedRcImage(tag, sha, async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === '/token') return Response.json({ token: 'fixture' });
    const data = registry.get(path.replace('/v2/belphegorprime/forgehands', ''));
    assert.ok(data);
    return new Response(data, { headers: { 'docker-content-digest': hash(data) } });
  });
  assert.equal(published.digest, hash(index));
});
