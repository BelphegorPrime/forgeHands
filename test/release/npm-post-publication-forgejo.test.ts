import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runForgejoNpmPostPublication } from '../../tools/npm-post-publication-forgejo.ts';
import { runNpmPostPublication } from '../../tools/npm-release-stage.ts';

const body = 'approved npm package';
const binding = {
  repository: 'team/app',
  version: '2.0.0',
  tag: 'v2.0.0',
  commitSha: 'b'.repeat(40),
  integrity: 'sha512-' + createHash('sha512').update(body).digest('base64'),
};
const destination = { repository: 'team/infra', base: 'main', file: 'app.env' };
const registry = 'https://registry.example/npm';
const env = {
  FORGEJO_SERVER_URL: 'https://git.szb.marcel.codes',
  FORGEJO_REPOSITORY: 'marcel/forgeHands',
  FH_NPM_EVENT: 'workflow_dispatch',
  FH_NPM_REF: 'refs/heads/master',
  FH_NPM_ACTOR: 'operator',
  FH_NPM_OPERATOR: 'operator',
  FH_NPM_POST_PUBLISH: '1',
  FH_NPM_REPO: binding.repository,
  FH_NPM_VERSION: binding.version,
  FH_NPM_TAG: binding.tag,
  FH_NPM_SHA: binding.commitSha,
  FH_NPM_SRI: binding.integrity,
  FH_NPM_READ_TOKEN: 'source-read-only',
  FH_NPM_DEPLOYMENT_BASE: destination.base,
  FH_NPM_DEPLOYMENT_TOKEN: 'target-draft-only',
  FH_NPM_PUBLICATION_APPROVAL: JSON.stringify({ ...binding, checks: ['ci / test'] }),
  FH_NPM_DEPLOYMENT_APPROVAL: JSON.stringify({ ...binding, destination }),
  RELEASE_REPOS: JSON.stringify({
    [binding.repository]: {
      artifact_check: { kind: 'npm', package: 'team-app', registry },
      deployment: { repository: destination.repository, file: destination.file, pin_pattern: 'APP_VERSION={version}' },
    },
  }),
};

test('Forgejo npm entry verifies a protected exact release, reports status and gates a separate draft', async (t) => {
  const FH_NPM_STATUS_DIR = await mkdtemp(join(tmpdir(), 'fh-npm-workflow-'));
  t.after(() => rm(FH_NPM_STATUS_DIR, { recursive: true, force: true }));
  const base = { ...env, FH_NPM_STATUS_DIR };
  let requests = 0;
  let registryReads = 0;
  let draftWrites = 0;
  let ciGood = false;
  let tagged = binding.commitSha;
  const send: typeof fetch = async (target, init) => {
    requests++;
    const url = new URL(String(target));
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    const headers = new Headers(init?.headers);
    if (url.origin === env.FORGEJO_SERVER_URL) {
      assert.equal(headers.get('authorization'), 'token source-read-only');
      if (url.pathname === '/api/v1/repos/team/app/commits/' + binding.commitSha + '/status')
        return Response.json({
          sha: binding.commitSha,
          state: 'success',
          total_count: 1,
          statuses: [{ context: 'ci / test', status: ciGood ? 'success' : 'pending' }],
        });
      assert.equal(url.pathname, '/api/v1/repos/team/app/tags/v2.0.0');
      return Response.json({ name: binding.tag, commit: { sha: tagged } });
    }
    registryReads++;
    assert.equal(url.origin, 'https://registry.example');
    assert.equal(headers.get('authorization'), null);
    if (url.pathname.endsWith('.tgz')) return new Response(body);
    return Response.json({
      name: 'team-app',
      version: binding.version,
      dist: { tarball: registry + '/team-app/-/team-app.tgz', integrity: binding.integrity },
    });
  };
  const stage: typeof runNpmPostPublication = (input, runtime) =>
    runNpmPostPublication(input, {
      ...runtime,
      propose: async (target, credentials, tag, approve) => {
        assert.deepEqual(target.binding, binding);
        assert.equal(credentials.token, 'target-draft-only');
        assert.deepEqual(await tag.observe(binding.repository, binding.tag), {
          kind: 'present',
          commitSha: binding.commitSha,
        });
        assert.equal(await approve(binding, { ...destination, file: 'other.env' }), false);
        assert.equal(await approve(binding, destination), true);
        draftWrites++;
        return { status: 'opened', pullRequest: 8, branch: 'fixture' };
      },
    });
  const deps = { send, stage };
  for (const change of [
    { FH_NPM_POST_PUBLISH: '0' },
    { FH_NPM_REF: 'refs/heads/testing' },
    { FH_NPM_ACTOR: 'other-user' },
    { FH_NPM_SHA: 'c'.repeat(40) },
    { FH_NPM_REQUEST_DRAFT: 'true', FH_NPM_DEPLOYMENT_APPROVAL: undefined },
  ])
    assert.notEqual((await runForgejoNpmPostPublication({ ...base, ...change }, deps)).status, 'verified');
  assert.equal(requests, 0);
  assert.equal((await runForgejoNpmPostPublication(base, deps)).status, 'blocked');
  assert.equal(registryReads, 0);
  ciGood = true;
  tagged = 'c'.repeat(40);
  assert.equal((await runForgejoNpmPostPublication(base, deps)).status, 'blocked');
  assert.equal(registryReads, 0);
  tagged = binding.commitSha;
  assert.deepEqual(await runForgejoNpmPostPublication(base, deps), { phase: 'artifact', status: 'verified' });
  assert.equal(registryReads, 2);
  assert.equal(draftWrites, 0);
  assert.deepEqual(await runForgejoNpmPostPublication({ ...base, FH_NPM_REQUEST_DRAFT: 'true' }, deps), {
    phase: 'deployment',
    status: 'opened',
    pullRequest: 8,
  });
  assert.equal(draftWrites, 1);
  assert.equal(registryReads, 2);
  assert.equal((await readdir(FH_NPM_STATUS_DIR)).filter((file) => file.endsWith('.json')).length, 6);
});
