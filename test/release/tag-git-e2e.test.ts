import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { commitReleaseTag } from '../../src/release/commit-tag.ts';
import { assessReleaseMerge } from '../../src/release/merge-evidence.ts';
import { pipelineGitTags } from '../../tools/rc-git-tags.ts';

test('verified release tags a real remote once, while missing approval and competing tags do not write', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'release-tag-pipeline-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const bare = join(root, 'forge.git');
  const work = join(root, 'pipeline');
  mkdirSync(work);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(root, 'init', '--bare', '-q', bare);
  git(work, 'init', '-q', '--initial-branch=master');
  git(work, 'config', 'user.name', 'Fixture');
  git(work, 'config', 'user.email', 'fixture@example.com');
  git(work, 'remote', 'add', 'origin', bare);
  writeFileSync(join(work, 'version.txt'), 'old\n');
  git(work, 'add', 'version.txt');
  git(work, 'commit', '-qm', 'previous');
  const previous = git(work, 'rev-parse', 'HEAD');
  writeFileSync(join(work, 'version.txt'), 'new\n');
  git(work, 'commit', '-qam', 'release');
  const source = git(work, 'rev-parse', 'HEAD');
  git(work, 'push', '-q', 'origin', 'master');

  const repository = 'fixture/project';
  const policy = {
    repository,
    defaultBranch: 'master',
    tagPattern: 'v{version}',
    prerelease: 'rc',
    requiredChecks: [{ source: 'forgejo-ci', name: 'test' }],
  };
  const proposal = { repository, pullRequest: 8, headSha: source, tag: 'v1.0.0-rc.2' };
  const merge = { ...proposal, mergeSha: source, merged: true, baseBranch: 'master' };
  const green = [{ ...policy.requiredChecks[0], commitSha: source, conclusion: 'success' }];
  const gate = (confirmed: boolean, tag = proposal.tag, checks = green) =>
    assessReleaseMerge(policy, { ...proposal, tag }, merge, checks, { ...merge, tag, confirmed });

  async function check() {
    const tags = pipelineGitTags(work, repository);
    assert.deepEqual(await commitReleaseTag(gate(false), tags), { status: 'blocked', reason: 'release_gate_closed' });
    assert.equal(git(bare, 'tag', '--list'), '');
    assert.equal((await commitReleaseTag(gate(true, proposal.tag, []), tags)).status, 'blocked');
    assert.equal(git(bare, 'tag', '--list'), '');

    assert.equal((await commitReleaseTag(gate(true), tags)).status, 'tagged');
    assert.equal(git(bare, 'rev-parse', 'refs/tags/' + proposal.tag), source);
    assert.equal((await commitReleaseTag(gate(true), pipelineGitTags(work, repository))).status, 'already_tagged');

    const conflicting = 'v1.0.0-rc.3';
    git(work, 'tag', '-a', conflicting, '-m', 'existing tag', previous);
    git(work, 'push', '-q', 'origin', 'refs/tags/' + conflicting);
    assert.deepEqual(await commitReleaseTag(gate(true, conflicting), tags), {
      status: 'blocked',
      reason: 'tag_conflict',
    });
    assert.equal(git(bare, 'rev-parse', 'refs/tags/' + conflicting + '^{}'), previous);
  }
  return check();
});
