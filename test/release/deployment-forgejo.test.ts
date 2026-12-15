import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { proposeDeploymentDraft } from '../../src/release/deployment-draft.ts';
import { npmDeploymentBranch, proposeNpmDeploymentDraft } from '../../tools/npm-release-deployment.ts';
import { verifyAndStoreNpmRelease } from '../../tools/npm-release-evidence.ts';
import { forgejoDeploymentDraft } from '../../tools/rc-deployment-forgejo.ts';
import { gitDeploymentDraft } from '../../tools/rc-deployment-git.ts';

const repository = 'marcel/infrastructure';
const image = 'ghcr.io/belphegorprime/forgehands';
const previousPin = image + ':old';
const path = 'stacks/forgehands/compose.yaml';
const branch = 'deploy/release/v1.0.0-rc.10';
const content = 'services:\n  app:\n    image: ' + previousPin + '\n';
const digest = 'sha256:' + 'c'.repeat(64);
const policy = {
  enabled: true,
  repository,
  sourceRepository: 'example/forgehands',
  sourceUrl: 'https://forge.example/example/forgehands',
  base: 'main',
  path,
  previousPin,
  image,
};
const receipt = {
  status: 'recorded',
  release: 42,
  tag: 'v1.0.0-rc.10',
  commitSha: 'd'.repeat(40),
  image,
  digest,
} as const;

for (const kind of ['oci', 'npm'] as const) {
  test(
    kind + ' deployment adapter opens one Forgejo draft and verifies it through HTTP without any other writes',
    async (t) => {
      const blob = 'npm fixture';
      const version = '1.0.0-rc.10';
      const binding = {
        repository: 'team/app',
        tag: 'v' + version,
        version,
        commitSha: receipt.commitSha,
        integrity: 'sha512-' + createHash('sha512').update(blob).digest('base64'),
      };
      const registry = 'https://registry.example/npm';
      const base = 'main';
      const npmPath = 'stacks/app/version.env';
      const npmBranch = npmDeploymentBranch(binding.repository, binding.tag, repository, base, npmPath);
      const npmTarget = kind === 'npm' ? { branch: npmBranch, base, path: npmPath } : undefined;
      const config = JSON.stringify({
        'team/app': {
          artifact_check: { kind: 'npm', package: 'team-app', registry },
          deployment: { repository, file: npmPath, pin_pattern: 'APP_VERSION={version}' },
        },
      });
      const selected =
        kind === 'npm'
          ? {
              path: npmPath,
              content: 'APP_VERSION=1.0.0-rc.9\n',
              branch: npmBranch,
              expected: 'APP_VERSION=' + version,
            }
          : { path, content, branch, expected: content.replace(previousPin, image + '@' + digest).trim() };
      const tag = { observe: async () => ({ kind: 'present', commitSha: binding.commitSha }) as const };
      const directory = mkdtempSync(join(tmpdir(), 'fh-draft-infra-test-'));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const proofDirectory = join(directory, 'proof');
      if (kind === 'npm') {
        mkdirSync(proofDirectory, { mode: 0o700 });
        await verifyAndStoreNpmRelease(proofDirectory, config, binding, tag, {
          send: async (target) =>
            String(target).endsWith('.tgz')
              ? new Response(blob)
              : Response.json({
                  name: 'team-app',
                  version,
                  dist: { tarball: registry + '/team-app/-/team-app.tgz', integrity: binding.integrity },
                }),
        });
      }
      const bare = join(directory, 'remote.git');
      const work = join(directory, 'work');
      const git = (cwd: string, ...args: string[]) =>
        execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
          cwd,
          encoding: 'utf8',
          timeout: 5000,
        }).trim();
      mkdirSync(work);
      git(directory, 'init', '--bare', '--quiet', bare);
      git(work, 'init', '--quiet', '-b', 'main');
      mkdirSync(dirname(join(work, selected.path)), { recursive: true });
      writeFileSync(join(work, selected.path), selected.content);
      writeFileSync(join(work, 'unrelated.txt'), 'unchanged');
      git(work, 'add', '.');
      git(work, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base');
      git(work, 'push', '-q', bare, 'main');
      const source = git(bare, 'rev-parse', 'refs/heads/main');
      const calls: string[] = [];
      let pull: Record<string, unknown> | null = null;
      let hideTotalCount = true;
      const server = createServer(async (req, res) => {
        try {
          const url = new URL(req.url ?? '/', 'http://fixture');
          assert.equal(req.headers.authorization, 'token fixture-token');
          assert.ok(url.pathname.startsWith('/api/v1/repos/' + repository + '/'));
          const route = url.pathname.split('/').slice(6).join('/');
          calls.push(req.method + ' ' + route);
          let result: unknown;
          if (req.method === 'GET' && route === 'branches/main') {
            result = { name: 'main', commit: { id: source } };
          } else if (req.method === 'GET' && route === 'pulls') {
            assert.equal(url.searchParams.get('head'), selected.branch);
            assert.equal(url.searchParams.get('base'), 'main');
            assert.equal(url.searchParams.get('state'), 'all');
            if (!hideTotalCount) res.setHeader('x-total-count', pull ? '1' : '0');
            result = pull ? [pull] : [];
          } else {
            assert.equal(req.method + ' ' + route, 'POST pulls');
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            assert.deepEqual(Object.keys(body).sort(), ['base', 'body', 'head', 'title']);
            assert.equal(body.head, selected.branch);
            assert.equal(body.base, 'main');
            assert.match(body.title, /^WIP: /);
            assert.equal(pull, null);
            pull = {
              number: 12,
              state: 'open',
              draft: true,
              title: body.title,
              body: body.body,
              head: {
                ref: selected.branch,
                sha: git(bare, 'rev-parse', 'refs/heads/' + selected.branch),
                repo: { full_name: repository },
              },
              base: { ref: 'main', repo: { full_name: repository } },
            };
            res.statusCode = 201;
            result = pull;
          }
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(result));
        } catch (error) {
          res.writeHead(500).end(String(error));
        }
      });
      const ready = once(server, 'listening');
      server.listen(0, '127.0.0.1');
      t.after(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          }),
      );
      await ready;
      const address = server.address();
      assert.ok(address && typeof address !== 'string');

      const evidence = gitDeploymentDraft({ repository, base: 'main', testLocalRemote: bare, npmTarget });
      t.after(() => evidence.close());
      const configureForge = (evidence: ReturnType<typeof gitDeploymentDraft>) =>
        forgejoDeploymentDraft(
          { repository, token: 'fixture-token', git: evidence, npmTarget },
          async (target, init) => {
            const url = new URL(String(target));
            assert.equal(url.origin, 'https://git.szb.marcel.codes');
            assert.equal(init?.redirect, 'error');
            return fetch('http://127.0.0.1:' + address.port + url.pathname + url.search, init);
          },
        );
      const forge = configureForge(evidence);
      const propose = (forge: ReturnType<typeof configureForge>, enabled = true) =>
        kind === 'npm'
          ? proposeNpmDeploymentDraft(
              { binding, config, proofDirectory, enabled },
              { forge, base },
              tag,
              async () => true,
            )
          : proposeDeploymentDraft(receipt, { ...policy, enabled }, forge);
      if (npmTarget) {
        await assert.rejects(evidence.readFile(source, path));
        await assert.rejects(evidence.inspectBranch(branch));
        await assert.rejects(forge.readTip('another-base'));
        await assert.rejects(
          forge.findPulls(
            npmBranch.replace(/.$/, '0') === npmBranch ? npmBranch.replace(/.$/, '1') : npmBranch.replace(/.$/, '0'),
            base,
          ),
        );
      }
      assert.equal((await propose(forge, false)).status, 'disabled');
      assert.equal(calls.length, 0);
      assert.deepEqual(await propose(forge), {
        status: 'blocked',
        reason: 'deployment_evidence_unavailable',
      });
      assert.equal(git(bare, 'for-each-ref', '--format=%(refname)'), 'refs/heads/main');
      hideTotalCount = false;
      assert.equal((await propose(forge)).status, 'opened');
      evidence.close();
      const freshEvidence = gitDeploymentDraft({ repository, base: 'main', testLocalRemote: bare, npmTarget });
      t.after(() => freshEvidence.close());
      assert.equal((await propose(configureForge(freshEvidence))).status, 'already_open');
      const target = git(bare, 'rev-parse', 'refs/heads/' + selected.branch);
      assert.equal(git(bare, 'rev-parse', target + '^'), source);
      assert.equal(git(bare, 'rev-parse', 'refs/heads/main'), source);
      assert.equal(git(bare, 'diff', '--name-only', source, target), selected.path);
      assert.equal(git(bare, 'show', target + ':' + selected.path), selected.expected);
      await assert.rejects(
        freshEvidence.createBranch(selected.branch, source, selected.path, selected.content + '# unrelated\n'),
      );
      assert.equal(git(bare, 'rev-parse', 'refs/heads/' + selected.branch), target);
      assert.deepEqual(
        calls.filter((call) => !call.startsWith('GET ')),
        ['POST pulls'],
      );
    },
  );
}
