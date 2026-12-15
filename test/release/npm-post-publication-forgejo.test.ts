import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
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
const sourceIssue = 27;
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
  FH_NPM_PUBLICATION_APPROVAL: JSON.stringify({ ...binding, sourceIssue, checks: ['ci / test'] }),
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
  let registryMissing = false;
  let draftWrites = 0;
  let ciGood = false;
  let tagged = binding.commitSha;
  const validLog = '# Changelog\n\n## 2.0.0 - 2026-12-14\n\nRelease issue: #27\n';
  let changelog = validLog;
  let issue = { number: sourceIssue, state: 'open' };
  let evidenceReads = 0;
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
      if (url.pathname === '/api/v1/repos/team/app/contents/CHANGELOG.md') {
        evidenceReads++;
        assert.equal(url.searchParams.get('ref'), binding.commitSha);
        const bytes = Buffer.from(changelog);
        return Response.json({
          path: 'CHANGELOG.md',
          type: 'file',
          encoding: 'base64',
          size: bytes.length,
          content: bytes.toString('base64'),
        });
      }
      if (url.pathname === '/api/v1/repos/team/app/issues/' + sourceIssue) return Response.json(issue);
      assert.equal(url.pathname, '/api/v1/repos/team/app/tags/v2.0.0');
      return Response.json({ name: binding.tag, commit: { sha: tagged } });
    }
    registryReads++;
    assert.equal(url.origin, 'https://registry.example');
    assert.equal(headers.get('authorization'), null);
    if (registryMissing) return new Response(null, { status: 404 });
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
        assert.deepEqual(target.source, { issue: sourceIssue, changelogLine: 3 });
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
  assert.equal(evidenceReads, 0);
  const draftRequest = { ...base, FH_NPM_REQUEST_DRAFT: 'true' };
  const expectedBlocked = { phase: 'deployment', status: 'blocked', reason: 'npm_release_source_not_verified' };
  for (const bad of [validLog.replace('#27', '#28'), validLog + '\n## 2.0.0\n', validLog.replace('2.0.0', '2.0.01')]) {
    changelog = bad;
    assert.deepEqual(await runForgejoNpmPostPublication(draftRequest, deps), expectedBlocked);
  }
  changelog = validLog;
  issue = { number: 28, state: 'open' };
  assert.deepEqual(await runForgejoNpmPostPublication(draftRequest, deps), expectedBlocked);
  issue = { number: sourceIssue, state: 'open' };
  assert.equal(draftWrites, 0);
  assert.deepEqual(await runForgejoNpmPostPublication({ ...base, FH_NPM_REQUEST_DRAFT: 'true' }, deps), {
    phase: 'deployment',
    status: 'opened',
    pullRequest: 8,
    handover: {
      issueUrl: 'https://git.szb.marcel.codes/team/app/issues/27',
      changelogUrl: 'https://git.szb.marcel.codes/team/app/src/commit/' + binding.commitSha + '/CHANGELOG.md#L3',
      releaseTag: binding.tag,
      commitSha: binding.commitSha,
      draftUrl: 'https://git.szb.marcel.codes/team/infra/pulls/8',
      action: 'review_deployment_draft',
    },
  });
  const timeout = { phase: 'artifact', status: 'blocked', reason: 'npm_artifact_wait_timeout' } as const;
  const timedOut = { send, stage: async () => timeout };
  const draftless = await runForgejoNpmPostPublication(base, timedOut);
  assert.deepEqual(draftless, {
    ...timeout,
    handover: {
      issueUrl: 'https://git.szb.marcel.codes/team/app/issues/27',
      changelogUrl: 'https://git.szb.marcel.codes/team/app/src/commit/' + binding.commitSha + '/CHANGELOG.md#L3',
      releaseTag: binding.tag,
      commitSha: binding.commitSha,
      action: 'check_registry_propagation',
    },
  });
  tagged = 'c'.repeat(40);
  assert.deepEqual(await runForgejoNpmPostPublication(base, timedOut), timeout);
  tagged = binding.commitSha;
  ciGood = false;
  assert.deepEqual(await runForgejoNpmPostPublication(base, timedOut), timeout);
  ciGood = true;
  changelog = validLog.replace('#27', '#28');
  assert.deepEqual(await runForgejoNpmPostPublication(base, timedOut), timeout);
  assert.equal(draftWrites, 1);
  assert.equal(registryReads, 2);
  assert.equal((await readdir(FH_NPM_STATUS_DIR)).filter((file) => file.endsWith('.json')).length, 14);

  // Run the real verification and journal path against a registry that never exposes the version.
  const timeoutDir = await mkdtemp(join(tmpdir(), 'fh-npm-workflow-timeout-'));
  t.after(() => rm(timeoutDir, { recursive: true, force: true }));
  changelog = validLog;
  registryMissing = true;
  let clock = 0;
  let waits = 0;
  assert.deepEqual(
    await runForgejoNpmPostPublication(
      { ...draftRequest, FH_NPM_STATUS_DIR: timeoutDir },
      {
        send,
        stage: (input, runtime) =>
          runNpmPostPublication(input, {
            ...runtime,
            verification: {
              ...runtime.verification,
              now: () => clock,
              delay: async (ms) => {
                waits++;
                clock += ms;
              },
            },
            propose: async () => {
              assert.fail('timeout must not open a deployment draft');
            },
          }),
      },
    ),
    draftless,
  );
  assert.ok(waits > 1);
  assert.equal(registryReads - 2, waits + 1);
  const files = await readdir(timeoutDir);
  assert.equal(files.length, 1);
  const status = JSON.parse(await readFile(join(timeoutDir, files[0]), 'utf8'));
  assert.equal(status.kind, 'forgehands-npm-release-status');
  assert.equal(status.status, 'blocked');
  assert.equal(status.reason, timeout.reason);
});

test('protected npm timeout comments once even after a lost response and never changes the issue', async (t) => {
  const FH_NPM_STATUS_DIR = await mkdtemp(join(tmpdir(), 'fh-npm-workflow-feedback-'));
  t.after(() => rm(FH_NPM_STATUS_DIR, { recursive: true, force: true }));
  const base = {
    ...env,
    FH_NPM_STATUS_DIR,
    FH_NPM_TIMEOUT_FEEDBACK: '1',
    FH_NPM_TIMEOUT_TICKET_TOKEN: 'issue-writer',
  };
  const timeout = { phase: 'artifact', status: 'blocked', reason: 'npm_artifact_wait_timeout' } as const;
  const comments: { body: string; user: { id: number } }[] = [];
  let writes = 0;
  let writerReads = 0;
  let truncated = false;
  let issueOpen = true;
  let moved = false;
  let tagReads = 0;
  let publicationMismatch = false;
  const scope = '/api/v1/repos/team/app/';
  const send: typeof fetch = async (target, init) => {
    const url = new URL(String(target));
    assert.equal(url.origin, env.FORGEJO_SERVER_URL);
    assert.equal(init?.redirect, 'error');
    const auth = new Headers(init?.headers).get('authorization');
    if (auth === 'token issue-writer') {
      writerReads++;
      if (init?.method === 'POST') {
        assert.equal(url.pathname, scope + 'issues/27/comments');
        assert.equal(url.search, '');
        const { body } = JSON.parse(String(init.body));
        assert.match(body, /before the verification timeout/);
        assert.match(body, /No deployment draft was created/);
        assert.match(body, /CHANGELOG\.md#L3/);
        assert.doesNotMatch(body, /issue-writer|sha512-/);
        comments.push({ body, user: { id: 8 } });
        writes++;
        throw new Error('lost response after write');
      }
      assert.equal(init?.method, 'GET');
      if (url.pathname === '/api/v1/user') return Response.json({ id: 8 });
      if (url.pathname === scope + 'issues/27')
        return Response.json({ number: 27, state: issueOpen ? 'open' : 'closed' });
      assert.equal(url.pathname, scope + 'issues/27/comments');
      return Response.json(comments, truncated ? { headers: { 'x-total-count': '100' } } : {});
    }
    assert.equal(auth, 'token source-read-only');
    assert.equal(init?.method, 'GET');
    if (url.pathname === scope + 'commits/' + binding.commitSha + '/status')
      return Response.json({
        sha: binding.commitSha,
        state: 'success',
        total_count: 1,
        statuses: [{ context: 'ci / test', status: publicationMismatch ? 'pending' : 'success' }],
      });
    if (url.pathname === scope + 'contents/CHANGELOG.md') {
      assert.equal(url.searchParams.get('ref'), binding.commitSha);
      const bytes = Buffer.from('# Changelog\n\n## 2.0.0\n\nRelease issue: #27\n');
      return Response.json({
        type: 'file',
        path: 'CHANGELOG.md',
        encoding: 'base64',
        size: bytes.length,
        content: bytes.toString('base64'),
      });
    }
    if (url.pathname === scope + 'issues/27') return Response.json({ number: 27, state: 'open' });
    assert.equal(url.pathname, scope + 'tags/v2.0.0');
    return Response.json({
      name: binding.tag,
      commit: { sha: moved && ++tagReads > 1 ? 'c'.repeat(40) : binding.commitSha },
    });
  };
  const run = async (change: NodeJS.ProcessEnv = {}, outcome = timeout) =>
    runForgejoNpmPostPublication({ ...base, ...change }, { send, stage: async () => outcome });
  const result = await run({ FH_NPM_TIMEOUT_FEEDBACK: undefined });
  assert.equal(result.status, 'blocked');
  assert.equal(writerReads, 0);
  assert.match(
    JSON.stringify(await run({ FH_NPM_TIMEOUT_TICKET_TOKEN: env.FH_NPM_READ_TOKEN })),
    /writer_not_configured/,
  );
  publicationMismatch = true;
  assert.deepEqual(await run(), timeout);
  assert.equal(writerReads, 0);
  publicationMismatch = false;
  moved = true;
  assert.match(JSON.stringify(await run()), /release_evidence_changed/);
  moved = false;
  truncated = true;
  assert.match(JSON.stringify(await run()), /unconfirmed/);
  truncated = false;
  issueOpen = false;
  assert.match(JSON.stringify(await run()), /ticket_closed/);
  assert.equal(writes, 0);
  issueOpen = true;
  assert.match(JSON.stringify(await run()), /"ticketFeedback":"recorded"/);
  assert.match(JSON.stringify(await run()), /"ticketFeedback":"already_recorded"/);
  assert.equal(writes, 1);
});
