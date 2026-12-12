import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { proposeDeploymentDraft } from '../src/release/deployment-draft.ts';
import { forgejoDeploymentDraft } from '../tools/rc-deployment-forgejo.ts';

const repository = 'marcel/infrastructure';
const image = 'ghcr.io/belphegorprime/forgehands';
const previousPin = image + ':old';
const source = 'a'.repeat(40);
const headSha = 'b'.repeat(40);
const path = 'stacks/forgehands/compose.yaml';
const branch = 'deploy/release/v1.0.0-rc.10';
const content = 'services:\n  app:\n    image: ' + previousPin + '\n';
const digest = 'sha256:' + 'c'.repeat(64);
const policy = { enabled: true, repository, base: 'main', path, previousPin, image };
const receipt = {
  status: 'recorded',
  release: 42,
  tag: 'v1.0.0-rc.10',
  commitSha: 'd'.repeat(40),
  image,
  digest,
} as const;

test('deployment adapter opens one Forgejo draft and verifies it through HTTP without any other writes', async (t) => {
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
        assert.equal(url.searchParams.get('head'), branch);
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
        assert.equal(body.head, branch);
        assert.equal(body.base, 'main');
        assert.match(body.title, /^WIP: /);
        assert.equal(pull, null);
        pull = {
          number: 12,
          state: 'open',
          draft: true,
          title: body.title,
          body: body.body,
          head: { ref: branch, sha: headSha, repo: { full_name: repository } },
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

  let ref: Awaited<ReturnType<ReturnType<typeof forgejoDeploymentDraft>['inspectBranch']>> = null;
  let gitWrites = 0;
  const forge = forgejoDeploymentDraft(
    {
      repository,
      token: 'fixture-token',
      git: {
        repository,
        async readFile(oid, file) {
          assert.equal(oid, source);
          assert.equal(file, path);
          return { mode: '100644', content };
        },
        async inspectBranch(name) {
          assert.equal(name, branch);
          return ref;
        },
        async createBranch(name, parent, file, next) {
          assert.equal(name, branch);
          assert.equal(ref, null);
          assert.equal(next, content.replace(previousPin, image + '@' + digest));
          gitWrites++;
          ref = { sha: headSha, parent, changes: [{ path: file, mode: '100644', content: next }] };
        },
      },
    },
    async (target, init) => {
      const url = new URL(String(target));
      assert.equal(url.origin, 'https://git.szb.marcel.codes');
      assert.equal(init?.redirect, 'error');
      return fetch('http://127.0.0.1:' + address.port + url.pathname + url.search, init);
    },
  );
  assert.equal((await proposeDeploymentDraft(receipt, { ...policy, enabled: false }, forge)).status, 'disabled');
  assert.equal(calls.length, 0);
  assert.deepEqual(await proposeDeploymentDraft(receipt, policy, forge), {
    status: 'blocked',
    reason: 'deployment_evidence_unavailable',
  });
  assert.equal(gitWrites, 0, 'incomplete pull evidence prevents even a branch write');
  hideTotalCount = false;
  assert.equal((await proposeDeploymentDraft(receipt, policy, forge)).status, 'opened');
  assert.equal((await proposeDeploymentDraft(receipt, policy, forge)).status, 'already_open');
  assert.equal(gitWrites, 1);
  assert.deepEqual(
    calls.filter((call) => !call.startsWith('GET ')),
    ['POST pulls'],
  );
});
