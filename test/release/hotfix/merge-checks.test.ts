import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { GitHubForge, githubTransport } from '#src/forge/github/index.js';
import { createForge, createTransport } from '#src/forge/index.js';
import { createHotfixMergeChecks } from '#src/release/hotfix/merge-checks.js';
import { resilientFetch } from '#src/utils/resilient-fetch.js';

const sha = '1a'.repeat(20);
const wrong = '2b'.repeat(20);
const repo = 'owner/source';
const mirror = 'mirror/project';
const branch = 'release/1.2';
const workflow = 61;
const runId = 99;
const attempt = 2;
const unavailable = /^Error: hotfix_merge_checks_unverified$/;

const nativeRepoId = 513;
const nativeRun = 156;
const nativeIndex = 31;
const nativeWorkflow = 'ci.yaml';
const nativeNames = ['lint', 'test'];
function greenForgejo() {
  return nativeNames.map((job, index) => ({
    context: 'ci / ' + job + ' (push)',
    status: 'success',
    target_url: '/' + repo + '/actions/runs/' + nativeIndex + '/jobs/' + index,
  }));
}
function nativeJobs() {
  return nativeNames.map((name, index) => ({
    id: 700 + index,
    run_id: nativeRun,
    repo_id: nativeRepoId,
    name,
    attempt: 1,
    status: 'success',
    html_url: 'https://forge.example/' + repo + '/actions/runs/' + nativeIndex + '/jobs/' + index + '/attempt/1',
  }));
}
function nativeRunResult() {
  return {
    id: nativeRun,
    index_in_repo: nativeIndex,
    repository: { full_name: repo, id: nativeRepoId },
    workflow_id: nativeWorkflow,
    event: 'push',
    trigger_event: 'push',
    prettyref: branch,
    commit_sha: sha,
    status: 'success',
    is_ref_deleted: false,
    is_fork_pull_request: false,
    updated: '2026-12-01T04:30:45Z',
    event_payload: JSON.stringify({ ref: 'refs/heads/' + branch, after: sha, head_commit: { id: sha } }),
  };
}
function greenGithub() {
  return [
    {
      name: 'Image amd64',
      status: 'completed',
      conclusion: 'success',
      head_sha: sha,
      run_id: runId,
      run_attempt: attempt,
    },
    {
      name: 'Image arm64',
      status: 'completed',
      conclusion: 'success',
      head_sha: sha,
      run_id: runId,
      run_attempt: attempt,
    },
  ];
}
function finishedRun() {
  return {
    id: runId,
    run_attempt: attempt,
    workflow_id: workflow,
    head_sha: sha,
    head_branch: branch,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    repository: { full_name: mirror },
    head_repository: { full_name: mirror },
  };
}

async function fixture(t: { after: (callback: () => void | Promise<void>) => void }) {
  const calls: string[] = [];
  let runsRead = 0;
  let forgeRunsRead = 0;
  const state = {
    forge: greenForgejo(),
    forgeRepo: repo,
    native: nativeRunResult(),
    nativeJobs: nativeJobs(),
    nativeRerun: false,
    nativeDuplicateRuns: false,
    github: greenGithub(),
    run: finishedRun(),
    nextRun: null as ReturnType<typeof finishedRun> | null,
    forgeSha: sha,
    forgeCount: undefined as number | null | undefined,
    pagination: false,
    transport: 200,
    redirectFollowed: false,
    extraRun: false,
  };
  const server = createServer((req, res) => {
    try {
      assert.equal(req.method, 'GET');
      const url = new URL(req.url!, 'http://127.0.0.1');
      calls.push(url.pathname);
      res.setHeader('content-type', 'application/json');
      const respond = (value: unknown) => res.end(JSON.stringify(value));
      if (url.pathname === '/redirect-target') {
        state.redirectFollowed = true;
        return respond({});
      }
      if (url.pathname === '/api/v1/repos/' + repo + '/commits/' + sha + '/status') {
        assert.equal(req.headers.authorization, 'token fixture-forgejo');
        assert.deepEqual(Object.fromEntries(url.searchParams), { page: '1', limit: '100' });
        if (state.transport === 307) return res.writeHead(307, { location: '/redirect-target' }).end();
        if (state.transport === 413) return res.end(' '.repeat(512 * 1024 + 1));
        if (state.transport !== 200) return res.writeHead(state.transport).end('{"error":"fixture-forgejo"}');
        if (state.forgeCount !== null) res.setHeader('x-total-count', state.forgeCount ?? state.forge.length);
        if (state.pagination) res.setHeader('link', '<http://127.0.0.1/next>; rel="next"');
        return respond({
          sha: state.forgeSha,
          repository: { full_name: state.forgeRepo, id: nativeRepoId },
          state: 'success',
          total_count: state.forge.length,
          statuses: state.forge,
        });
      }
      if (url.pathname === '/api/v1/repos/' + repo + '/actions/runs') {
        assert.equal(req.headers.authorization, 'token fixture-forgejo');
        assert.deepEqual(Object.fromEntries(url.searchParams), {
          event: 'push',
          ref: 'refs/heads/' + branch,
          head_sha: sha,
          workflow_id: nativeWorkflow,
          page: '1',
          limit: '20',
        });
        forgeRunsRead++;
        const run =
          state.nativeRerun && forgeRunsRead % 2 === 0 ? { ...state.native, status: 'running' } : state.native;
        const workflow_runs = state.nativeDuplicateRuns ? [run, run] : [run];
        return respond({ total_count: workflow_runs.length, workflow_runs });
      }
      if (url.pathname === '/api/v1/repos/' + repo + '/actions/runs/' + nativeRun + '/jobs') {
        assert.equal(req.headers.authorization, 'token fixture-forgejo');
        assert.equal(url.search, '');
        return respond(state.nativeJobs);
      }
      assert.equal(req.headers.authorization, 'Bearer fixture-github');
      if (url.pathname === '/repos/' + mirror + '/actions/workflows/' + workflow + '/runs') {
        assert.deepEqual(Object.fromEntries(url.searchParams), {
          event: 'push',
          branch,
          per_page: '20',
          page: '1',
          head_sha: sha,
        });
        runsRead++;
        const run = runsRead % 2 === 0 && state.nextRun ? state.nextRun : state.run;
        const workflow_runs = state.extraRun ? [run, run] : [run];
        return respond({ total_count: workflow_runs.length, workflow_runs });
      }
      assert.equal(url.pathname, '/repos/' + mirror + '/actions/runs/' + runId + '/attempts/' + attempt + '/jobs');
      assert.deepEqual(Object.fromEntries(url.searchParams), { per_page: '100', page: '1' });
      return respond({ total_count: state.github.length, jobs: state.github });
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const binding = {
    origin: 'https://forge.example',
    repository: repo,
    forgejoWorkflowId: nativeWorkflow,
    forgejoWorkflowName: 'ci',
    forgejoJobs: nativeNames,
    mirror,
    githubWorkflowId: workflow,
    githubJobs: greenGithub().map(({ name }) => name),
    releaseBranch: branch,
  };
  // The forges build their own requests; this seam only checks the origin and the safety options, then answers from the local server.
  const send = (input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(input instanceof Request ? input.url : String(input));
    assert.ok(
      (target.origin === binding.origin && target.pathname.startsWith('/api/v1/repos/' + repo + '/')) ||
        (target.origin === 'https://api.github.com' && target.pathname.startsWith('/repos/' + mirror + '/actions/')),
    );
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    return fetch('http://127.0.0.1:' + address.port + target.pathname + target.search, init);
  };
  // The application's client, with one attempt: the fixture serves each read once.
  const client = resilientFetch(send, { timeoutMs: 10_000, retry: { retries: 0, baseDelayMs: 0, maxDelayMs: 0 } });
  const source = createForge(
    { forge: 'forgejo' },
    createTransport(
      {
        forge: 'forgejo',
        forgeAccess: { url: binding.origin, token: 'fixture-forgejo' },
        timeoutMs: 10_000,
        dryRun: false,
        dryRunRepos: new Set(),
      },
      client,
    ),
  );
  const mirrorForge = new GitHubForge(githubTransport({ token: 'fixture-github', timeoutMs: 10_000 }, client));
  const reader = createHotfixMergeChecks(binding, source, mirrorForge);
  return { reader, binding, state, calls, source, mirrorForge };
}

test('reads exact Forgejo contexts and the exact GitHub workflow attempt after a maintenance merge', async (t) => {
  const { reader, calls } = await fixture(t);
  const checks = await reader.readChecks(repo, sha);
  assert.deepEqual(checks, [
    { source: 'forgejo', name: 'ci / lint (push)', commitSha: sha, conclusion: 'success' },
    { source: 'forgejo', name: 'ci / test (push)', commitSha: sha, conclusion: 'success' },
    { source: 'github-image', name: 'Image amd64', commitSha: sha, conclusion: 'success' },
    { source: 'github-image', name: 'Image arm64', commitSha: sha, conclusion: 'success' },
  ]);
  assert.deepEqual(calls, [
    '/api/v1/repos/' + repo + '/commits/' + sha + '/status',
    '/api/v1/repos/' + repo + '/actions/runs',
    '/api/v1/repos/' + repo + '/actions/runs/' + nativeRun + '/jobs',
    '/api/v1/repos/' + repo + '/actions/runs',
    '/repos/' + mirror + '/actions/workflows/' + workflow + '/runs',
    '/repos/' + mirror + '/actions/runs/' + runId + '/attempts/' + attempt + '/jobs',
    '/repos/' + mirror + '/actions/workflows/' + workflow + '/runs',
  ]);
  assert.deepEqual(
    reader.required,
    checks.map(({ source, name }) => ({ source, name })),
  );
});

test('rejects unknown repository and bad policy before calling either provider', async (t) => {
  const { reader, binding, calls } = await fixture(t);
  await assert.rejects(reader.readChecks('other/source', sha), unavailable);
  await assert.rejects(reader.readChecks(repo, '0'.repeat(40)), unavailable);
  const { source, mirrorForge } = await fixture(t);
  assert.throws(
    () => createHotfixMergeChecks({ ...binding, origin: 'https://example.test/other/' }, source, mirrorForge),
    unavailable,
  );
  assert.throws(
    () => createHotfixMergeChecks({ ...binding, githubJobs: ['A', 'A'] }, source, mirrorForge),
    unavailable,
  );
  assert.throws(() => createHotfixMergeChecks({ ...binding, forgejoJobs: [] }, source, mirrorForge), unavailable);
  assert.deepEqual(calls, []);
});

test('rejects stale, ambiguous, skipped or untrusted Forgejo contexts and incomplete transport', async (t) => {
  const { reader, state, calls } = await fixture(t);
  const reject = () => assert.rejects(reader.readChecks(repo, sha), unavailable);
  state.forgeCount = 3;
  await reject();
  state.forgeCount = null;
  await reject();
  state.forgeCount = undefined;
  state.pagination = true;
  await reject();
  state.pagination = false;
  state.forgeSha = wrong;
  await reject();
  state.forgeSha = sha;
  state.forge[0].status = 'skipped';
  await reject();
  state.forge = [...greenForgejo(), greenForgejo()[0]];
  await reject();
  state.forge = greenForgejo();
  state.forgeRepo = 'other/repository';
  await reject();
  state.forgeRepo = repo;
  state.forge = greenForgejo().slice(1);
  await reject();
  state.forge = greenForgejo();
  state.transport = 307;
  await reject();
  assert.equal(state.redirectFollowed, false);
  state.transport = 413;
  await reject();
  state.transport = 503;
  await reject();
  assert.ok(calls.every((path) => path.startsWith('/api/v1/repos/' + repo + '/')));
});

test('rejects extra GitHub runs, skipped and in-progress jobs, wrong context and changes to the selected attempt', async (t) => {
  const { reader, state } = await fixture(t);
  const reject = () => assert.rejects(reader.readChecks(repo, sha), unavailable);
  state.extraRun = true;
  await reject();
  state.extraRun = false;
  state.run = { ...finishedRun(), head_sha: wrong };
  await reject();
  state.run = { ...finishedRun(), status: 'in_progress' };
  await reject();
  state.run = { ...finishedRun(), head_repository: { full_name: 'other/project' } };
  await reject();
  state.run = finishedRun();
  state.github[0].conclusion = 'skipped';
  await reject();
  state.github = greenGithub();
  state.github[0].status = 'in_progress';
  await reject();
  state.github = greenGithub();
  state.github[0].head_sha = wrong;
  await reject();
  state.github = [...greenGithub(), greenGithub()[0]];
  await reject();
  state.github = greenGithub();
  state.github[0].run_attempt = 1;
  await reject();
});

test('new GitHub attempt between inventory and read-back blocks the prior green attempt', async (t) => {
  const { reader, state, calls } = await fixture(t);
  state.nextRun = { ...finishedRun(), run_attempt: 3 };
  await assert.rejects(reader.readChecks(repo, sha), unavailable);
  assert.equal(calls.length, 7);
});

test('the Forgejo workflow and native job must corroborate green context names', async (t) => {
  const { reader, state } = await fixture(t);
  const reject = () => assert.rejects(reader.readChecks(repo, sha), unavailable);
  state.native.commit_sha = wrong;
  await reject();
  state.native = { ...nativeRunResult(), workflow_id: 'wrong.yml' };
  await reject();
  state.native = {
    ...nativeRunResult(),
    event_payload: JSON.stringify({ ref: 'refs/tags/' + branch, after: sha, head_commit: { id: sha } }),
  };
  await reject();
  state.native = nativeRunResult();
  state.nativeDuplicateRuns = true;
  await reject();
  state.nativeDuplicateRuns = false;
  state.nativeJobs[0].status = 'skipped';
  await reject();
  state.nativeJobs = nativeJobs();
  state.nativeJobs[0].run_id = 1;
  await reject();
  state.nativeJobs = nativeJobs();
  state.forge[0].target_url = 'https://other.example' + state.forge[0].target_url;
  await reject();
});

test('a Forgejo rerun that starts while observing the native job blocks its previous combined status', async (t) => {
  const { reader, state, calls } = await fixture(t);
  state.nativeRerun = true;
  await assert.rejects(reader.readChecks(repo, sha), unavailable);
  assert.equal(calls.length, 4);
});
