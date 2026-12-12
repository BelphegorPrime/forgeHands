import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectHotfixGit } from '../src/release/hotfix-git.ts';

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
