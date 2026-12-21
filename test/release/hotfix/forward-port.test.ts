import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareHotfixForwardPort } from '#src/release/hotfix/forward-port.js';

import { proposeHotfixForwardPort } from '#src/release/hotfix/forward-pr.js';

test('forward-port prepares just the verified merge delta and never touches either source ref', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'forgehands-test-forward-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (name: string, value: string) => writeFileSync(join(directory, name), value + '\n');
  git('init', '-q', '--initial-branch=main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  write('bug.txt', 'broken');
  git('add', 'bug.txt');
  git('commit', '-qm', 'stable base');
  const releaseBaseSha = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'fix');
  write('bug.txt', 'fixed');
  git('commit', '-qam', 'fix: restore behavior');
  const approvedHeadSha = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'release-local', releaseBaseSha);
  git('merge', '--no-ff', '-qm', 'merge hotfix', 'fix');
  const mergedSha = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/release/1.2', mergedSha);
  git('checkout', '-q', 'main');
  write('feature.txt', 'new feature unrelated to bug');
  git('add', 'feature.txt');
  git('commit', '-qm', 'feat: unrelated main feature');
  const defaultSha = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', defaultSha);
  const input = {
    directory,
    pullNumber: 16,
    releaseBranch: 'release/1.2',
    defaultBranch: 'main',
    releaseBaseSha,
    approvedHeadSha,
    mergedSha,
    defaultSha,
  };
  const refs = git('show-ref');
  const result = prepareHotfixForwardPort(input);
  assert.equal(result.status, 'planned');
  if (result.status !== 'planned') assert.fail();
  assert.equal(result.branch, 'ai/forward-16');
  assert.equal(result.destinationSha, defaultSha);
  assert.ok(result.patch.includes('cherry picked from commit ' + mergedSha));
  assert.ok(result.patch.includes('diff --git a/bug.txt b/bug.txt'));
  assert.ok(!result.patch.includes('feature.txt'));
  assert.equal(git('show-ref'), refs);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(prepareHotfixForwardPort({ ...input, defaultSha: releaseBaseSha }).status, 'blocked');
  assert.equal(prepareHotfixForwardPort({ ...input, approvedHeadSha: releaseBaseSha }).status, 'blocked');

  let drafts = 0;
  let opens: Array<{
    number: number;
    repository: string;
    source: string;
    destination: string;
    headSha: string;
    sourceMerge: string;
  }> = [];
  const headSha = 'a'.repeat(40);
  const writer = {
    find: async () => opens,
    defaultTip: async () => defaultSha,
    ensureBranch: async (_repo: string, plan: typeof result, allowCreate: boolean) => {
      assert.equal(allowCreate, opens.length === 0);
      assert.equal(plan.sourceSha, mergedSha);
      assert.equal(plan.destinationSha, defaultSha);
      return headSha;
    },
    createDraft: async (
      repository: string,
      pr: { source: string; destination: string; title: string; body: string },
    ) => {
      drafts++;
      assert.equal(pr.title, 'fix: forward-port of #16');
      assert.doesNotMatch(pr.body, /closes #/i);
      opens = [
        { number: 123, repository, source: pr.source, destination: pr.destination, headSha, sourceMerge: mergedSha },
      ];
      throw Error('reply was lost after creation');
    },
  };
  const exact = {
    repository: 'owner/repo',
    issue: 16,
    pullNumber: 16,
    releaseBranch: input.releaseBranch,
    releaseBaseSha,
    headSha: approvedHeadSha,
    mergeSha: mergedSha,
  };
  const required = [
    { source: 'forgejo', name: 'ci/test' },
    { source: 'github', name: 'image E2E' },
  ];
  const evidence = {
    operator: 'marcel',
    merge: { ...exact, merged: true },
    approval: { ...exact, confirmed: true, confirmedBy: 'marcel' },
    required,
    checks: required.map((check) => ({ ...check, commitSha: mergedSha, conclusion: 'success' })),
  };
  const proposal = { repository: 'owner/repo', issue: 16, verifiedMerge: input, writer, evidence };
  const cases = [
    [{ ...evidence, merge: { ...evidence.merge, merged: false } }, 'forward_port_merge_unverified'],
    [{ ...evidence, approval: { ...evidence.approval, headSha: releaseBaseSha } }, 'forward_port_not_confirmed'],
    [{ ...evidence, approval: { ...evidence.approval, confirmedBy: 'forge-bot' } }, 'forward_port_not_confirmed'],
    [
      { ...evidence, checks: evidence.checks.map((check) => ({ ...check, commitSha: approvedHeadSha })) },
      'forward_port_ci_not_green',
    ],
    [{ ...evidence, checks: [...evidence.checks, evidence.checks[0]] }, 'forward_port_ci_not_green'],
    [{ ...evidence, checks: evidence.checks.slice(1) }, 'forward_port_ci_not_green'],
  ] as const;
  const neverCalled = async () => assert.fail('must not inspect or write forge before evidence is green');
  for (const [invalid, reason] of cases) {
    assert.deepEqual(
      await proposeHotfixForwardPort({
        ...proposal,
        evidence: invalid,
        writer: { find: neverCalled, defaultTip: neverCalled, ensureBranch: neverCalled, createDraft: neverCalled },
      }),
      { status: 'blocked', reason },
    );
  }
  assert.equal(drafts, 0);
  assert.deepEqual(await proposeHotfixForwardPort(proposal), { status: 'proposed', pullNumber: 123 });
  assert.deepEqual(await proposeHotfixForwardPort(proposal), { status: 'already_proposed', pullNumber: 123 });
  opens[0].destination = 'release/1.2';
  assert.deepEqual(await proposeHotfixForwardPort(proposal), {
    status: 'blocked',
    reason: 'forward_port_pull_conflict',
  });
  assert.equal(drafts, 1);

  write('bug.txt', 'different edit to the same line');
  git('commit', '-qam', 'change same line on main');
  const newer = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', newer);
  assert.deepEqual(prepareHotfixForwardPort({ ...input, defaultSha: newer }), {
    status: 'blocked',
    reason: 'forward_port_conflict',
  });
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-parse', 'HEAD'), newer);
  assert.equal(git('rev-parse', 'refs/remotes/origin/release/1.2'), mergedSha);
});
