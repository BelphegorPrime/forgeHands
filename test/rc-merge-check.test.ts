import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../tools/rc-merge-check.ts', import.meta.url));
const feedback = fileURLToPath(new URL('../tools/rc-merge-ci-ticket.ts', import.meta.url));

test('the workflow CLI checks a release commit in a real git history with named remote CI evidence', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-merge-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const write = (file: string, value: string) => writeFileSync(join(cwd, file), value);
  const versions = (version: string, command: string) => {
    write('package.json', JSON.stringify({ version, scripts: { test: command } }));
    write('package-lock.json', JSON.stringify({ version, packages: { '': { version } } }));
    write('openapi.yaml', 'openapi: 3.2.0\ninfo:\n  version: ' + version + '\n');
    write('CHANGELOG.md', '## ' + version + '\n\n- Release notes.\n');
  };
  git('init', '-q', '--initial-branch=master');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.com');
  versions('1.0.0-rc.8', 'node --test');
  git('add', '.');
  git('commit', '-qm', 'previous release');
  const source = git('rev-parse', 'HEAD');
  versions('1.0.0-rc.9', 'node --test');
  git(
    'commit',
    '-qa',
    '-m',
    'chore: release v1.0.0-rc.9',
    '-m',
    'Release intent: issue #23, comment 61; source ' + source + '.',
  );
  const sha = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/master', sha);

  const fake = join(cwd, 'fake-fetch.mjs');
  writeFileSync(
    fake,
    `
    import { appendFileSync, existsSync, readFileSync } from 'node:fs';
    const { MERGE, WRONG_ARM, BRANCH, MISSING_LINT, BAD_REQUESTER } = process.env;
    const calls = 'fixture-posts.log';
    let posted = existsSync(calls) ? readFileSync(calls, 'utf8') : undefined;
    const repo = { full_name: 'marcel/forgeHands' };
    const jobs = ['Test', 'Build image once', 'Isolated Forgejo E2E (amd64)', 'Isolated Forgejo E2E (arm64)'];
    globalThis.fetch = async (url, options) => {
      const { origin, pathname, searchParams } = url;
      if (origin === 'https://git.szb.marcel.codes' && pathname.endsWith('/pulls/8'))
        return Response.json({ number: 8, merged: true, merge_commit_sha: MERGE,
          head: { sha: MERGE, ref: BRANCH, repo }, base: { ref: 'master', repo } });
      if (origin === 'https://git.szb.marcel.codes' && pathname.endsWith('/commits/' + MERGE + '/status'))
        return Response.json({ sha: MERGE, state: 'success', total_count: MISSING_LINT === '1' ? 1 : 2,
          statuses: ['ci / test (push)', ...(MISSING_LINT === '1' ? [] : ['ci / lint (push)'])]
            .map((context) => ({ context, status: 'success' })) });
      if (origin === 'https://api.github.com' && pathname.endsWith('/workflows/ghcr.yml/runs') &&
          searchParams.get('head_sha') === MERGE)
        return Response.json({ total_count: 1, workflow_runs: [{ id: 5, run_attempt: 1, head_sha: MERGE,
          head_branch: 'master', event: 'push', status: 'completed', conclusion: 'success' }] });
      if (origin === 'https://api.github.com' && pathname.endsWith('/runs/5/attempts/1/jobs'))
        return Response.json({ total_count: jobs.length, jobs: jobs.map((name) => ({
          name, head_sha: WRONG_ARM === '1' && name.endsWith('(arm64)') ? 'a'.repeat(40) : MERGE,
          status: 'completed', conclusion: 'success',
        })) });
      if (origin === 'https://git.szb.marcel.codes' && options?.headers?.authorization === 'token ticket-only') {
        if (pathname === '/api/v1/user') return Response.json({ id: 33 });
        if (pathname.endsWith('/issues/23') && options.method === 'GET') return Response.json({ number: 23, state: 'open' });
        if (pathname.endsWith('/issues/23/comments')) {
          if (options.method === 'POST') {
            if (existsSync(calls)) throw new Error('duplicate_write');
            posted = JSON.parse(options.body).body;
            appendFileSync(calls, posted);
            throw new Error('lost_response');
          }
          if (options.method === 'GET')
            return Response.json([
              { id: 61, body: '/forgehands release', user: { login: BAD_REQUESTER ? 'other' : 'operator' } },
              ...(posted ? [{ id: 77, body: posted, user: { id: 33 } }] : []),
            ]);
        }
      }
      throw new Error('unexpected_request');
    };
  `,
  );
  const run = (vars: Record<string, string>, merge = sha, feedbackMode = false) => {
    const child = spawnSync(process.execPath, ['--import', fake, ...(feedbackMode ? [feedback] : [cli, '8', merge])], {
      cwd,
      env: {
        ...process.env,
        FORGEJO_TOKEN: 'test-fixture',
        FORGEJO_SERVER_URL: 'https://git.szb.marcel.codes',
        FORGEJO_REPOSITORY: 'marcel/forgeHands',
        BRANCH: 'release/rc/1.0.0-rc.9',
        MERGE: merge,
        RC_MERGE_CI_FEEDBACK: '1',
        RC_MERGE_CI_PR: '8',
        RC_MERGE_CI_SHA: merge,
        RC_MERGE_CI_WAIT_REASON: 'forgejo_merge_ci_not_green',
        RC_MERGE_CI_FEEDBACK_TOKEN: 'ticket-only',
        RC_MERGE_CI_REQUESTER: 'operator',
        RC_WORKFLOW_EVENT: 'pull_request',
        RC_WORKFLOW_RUN_ID: '98',
        ...vars,
      },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(child.stderr, '');
    return { exit: child.status, ...JSON.parse(child.stdout) };
  };
  assert.deepEqual(run({}), {
    exit: 0,
    status: 'verified',
    repository: 'marcel/forgehands',
    tag: 'v1.0.0-rc.9',
    commitSha: sha,
    pullRequest: 8,
  });
  assert.deepEqual(run({ WRONG_ARM: '1' }), { exit: 1, status: 'blocked', reason: 'merge_ci_not_green' });
  assert.deepEqual(run({ MISSING_LINT: '1' }), { exit: 1, status: 'blocked', reason: 'forgejo_merge_ci_not_green' });
  assert.deepEqual(run({ BRANCH: 'feat/example' }), {
    exit: 1,
    status: 'blocked',
    reason: 'not_a_release_candidate_branch',
  });
  assert.deepEqual(run({ RC_MERGE_CI_FEEDBACK: '' }, sha, true), { exit: 0, status: 'disabled' });
  assert.deepEqual(run({}, sha, true), { exit: 0, status: 'not_reportable' });
  assert.deepEqual(run({ MISSING_LINT: '1', BRANCH: 'feat/example' }, sha, true), {
    exit: 0,
    status: 'not_reportable',
  });
  assert.deepEqual(run({ MISSING_LINT: '1', BAD_REQUESTER: '1' }, sha, true), {
    exit: 1,
    status: 'blocked',
    reason: 'merge_ci_feedback_unconfirmed',
  });
  assert.deepEqual(run({ MISSING_LINT: '1' }, sha, true), { exit: 0, status: 'merge_ci_feedback_recorded' });
  assert.deepEqual(run({ MISSING_LINT: '1' }, sha, true), { exit: 0, status: 'merge_ci_feedback_recorded' });
  git('commit', '--amend', '--allow-empty', '-qm', 'unrelated candidate outside master');
  const other = git('rev-parse', 'HEAD');
  assert.deepEqual(run({}, other), { exit: 1, status: 'blocked', reason: 'merge_not_on_default_branch' });
  git('reset', '--hard', sha + '^');
  versions('1.0.0-rc.9', 'echo unrelated');
  git('commit', '-qam', 'unexpected package change');
  const bad = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/master', bad);
  assert.deepEqual(run({}, bad), { exit: 1, status: 'blocked', reason: 'package_changed_beyond_version' });
  assert.equal(git('tag', '--list'), '');
});
