import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { holdHotfixIntent } from '../../../src/release/held-intent.ts';
import { inspectHotfixGit } from '../../../src/release/hotfix/git.ts';
import { planHeldHotfix } from '../../../src/release/hotfix/preflight.ts';

test('real Git proves the selected maintenance ancestry without inheriting an unrelated master feature', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'forgehands-hotfix-git-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '--initial-branch=master');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.com');
  writeFileSync(join(directory, 'release.txt'), 'old stable\n');
  git('add', 'release.txt');
  git('commit', '-qm', 'stable root');
  const first = git('rev-parse', 'HEAD');
  git('tag', 'v1.0.0');
  git('checkout', '-qb', 'line');
  writeFileSync(join(directory, 'release.txt'), 'latest stable\n');
  git('commit', '-qam', 'fix: latest patch');
  const stable = git('rev-parse', 'HEAD');
  git('tag', '-a', 'v1.0.1', '-m', 'stable patch');
  writeFileSync(join(directory, 'release.txt'), 'patch awaiting approval\n');
  git('commit', '-qam', 'fix: pending patch');
  const tip = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'master');
  writeFileSync(join(directory, 'future.txt'), 'not part of the hotfix\n');
  git('add', 'future.txt');
  git('commit', '-qm', 'feat: future master');
  const master = git('rev-parse', 'HEAD');
  const ref = 'refs/remotes/origin/release/1.0';
  const params = {
    directory,
    authorizedHuman: true,
    refsComplete: true,
    base: 'v1.0.0',
    releases: [
      { tag: 'v1.0.0', commitSha: first, published: true },
      { tag: 'v1.0.1', commitSha: stable, published: true },
    ],
  };
  assert.deepEqual(inspectHotfixGit(params), {
    status: 'planned',
    branch: 'release/1.0',
    baseTag: 'v1.0.1',
    baseSha: stable,
    createBranch: true,
    nextVersion: '1.0.2',
  });
  git('update-ref', ref, tip);
  assert.deepEqual(inspectHotfixGit(params), {
    status: 'planned',
    branch: 'release/1.0',
    baseTag: 'v1.0.1',
    baseSha: tip,
    createBranch: false,
    nextVersion: '1.0.2',
  });
  git('update-ref', ref, master);
  assert.deepEqual(inspectHotfixGit(params), { status: 'blocked', reason: 'hotfix_branch_not_on_line' });
  assert.equal(git('rev-parse', 'HEAD'), master);
  assert.deepEqual(inspectHotfixGit({ ...params, releases: [params.releases[0]] }), {
    status: 'blocked',
    reason: 'hotfix_refs_unverified',
  });
  assert.deepEqual(
    inspectHotfixGit({ ...params, releases: [params.releases[0], { ...params.releases[1], commitSha: master }] }),
    { status: 'blocked', reason: 'hotfix_refs_unverified' },
  );
});

test('a held signed request is bound to the exact repository, issue, stable line and Git commit', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'forgehands-hotfix-held-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'git');
  const holdsDirectory = join(root, 'holds');
  mkdirSync(directory);
  mkdirSync(holdsDirectory, { mode: 0o700 });
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '--initial-branch=master');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.com');
  git('commit', '--allow-empty', '-qm', 'stable root');
  const stable = git('rev-parse', 'HEAD');
  git('tag', 'v1.2.3');
  git('commit', '--allow-empty', '-qm', 'feat: unrelated master feature');
  const master = git('rev-parse', 'HEAD');
  const now = 1_800_000_000_000;
  const repository = 'owner/repo';
  const issue = 16;
  const commentId = 42;
  await holdHotfixIntent(
    holdsDirectory,
    { repository, issue, commentId, author: 'marcel', createdAt: now - 1 },
    'release/1.2',
  );
  const evidence = {
    repository,
    directory,
    refsComplete: true,
    releases: [{ tag: 'v1.2.3', commitSha: stable, published: true }],
  };
  const input = {
    holdsDirectory,
    origin: 'https://forge.example',
    repository,
    issue,
    commentId,
    humanLogin: 'marcel',
    enabledFrom: now - 100,
    now,
    evidence,
  };
  assert.deepEqual(await planHeldHotfix(input), {
    status: 'planned',
    origin: 'https://forge.example',
    repository,
    issue,
    commentId,
    authorizedBy: 'marcel',
    branch: 'release/1.2',
    baseSha: stable,
    baseTag: 'v1.2.3',
    createBranch: true,
    nextVersion: '1.2.4',
  });
  for (const mismatch of [
    { issue: 99 },
    { commentId: 99 },
    { humanLogin: 'other' },
    { now: now + 300_000 },
    { evidence: { ...evidence, repository: 'owner/other' } },
    { evidence: { ...evidence, refsComplete: false } },
  ])
    assert.equal((await planHeldHotfix({ ...input, ...mismatch })).status, 'blocked');
  assert.equal(git('rev-parse', 'HEAD'), master);
  assert.equal(git('for-each-ref', '--format=%(refname)', 'refs/heads'), 'refs/heads/master');
  assert.equal(git('tag', '--list'), 'v1.2.3');
});
