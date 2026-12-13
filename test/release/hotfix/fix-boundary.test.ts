import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { hotfixMetadataPaths, proveHotfixFixBoundary } from '../../../src/release/hotfix/fix-boundary.ts';
import { prepareVerifiedHotfixForwardPort } from '../../../src/release/hotfix/forward-port.ts';

function fixture(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'hotfix-fix-boundary-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
  const write = (path: string, value: string) => {
    const target = join(directory, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, value);
  };
  const commit = (title: string) => {
    git('add', '-A');
    git('commit', '-qm', title);
    return git('rev-parse', 'HEAD');
  };
  const expectedMetadata = {
    'CHANGELOG.md': '# Changes\n\n## 1.2.4\n\n- Fix regression\n',
    'openapi.yaml': 'info:\n  version: 1.2.4\n',
    'package-lock.json': '{"version":"1.2.4","packages":{"":{"version":"1.2.4"}}}\n',
    'package.json': '{"version":"1.2.4"}\n',
  };
  git('init', '-q', '-b', 'release/1.2');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  for (const path of hotfixMetadataPaths) write(path, expectedMetadata[path].replaceAll('1.2.4', '1.2.3'));
  write('src/fix.ts', 'before\n');
  const baseSha = commit('stable base');
  const finish = (modify?: () => void) => {
    write('src/fix.ts', 'after\n');
    const fixSha = commit('fix regression');
    for (const path of hotfixMetadataPaths) write(path, expectedMetadata[path]);
    modify?.();
    const reviewedSha = commit('prepare release 1.2.4');
    return { directory, baseSha, fixSha, reviewedSha, expectedMetadata };
  };
  return { directory, baseSha, write, commit, finish, git };
}

test('proves the exact fix delta without including the generated release files', (t) => {
  const input = fixture(t).finish();
  const { baseSha, fixSha, reviewedSha } = input;
  assert.deepEqual(proveHotfixFixBoundary(input), { status: 'verified', baseSha, fixSha, reviewedSha });
});

test('rejects code or a mode change hidden in the release metadata commit', (t) => {
  const first = fixture(t);
  const extra = first.finish(() => first.write('src/feature.ts', 'unexpected\n'));
  assert.deepEqual(proveHotfixFixBoundary(extra), { status: 'blocked', reason: 'hotfix_unexpected_metadata_paths' });

  const second = fixture(t);
  const changedMode = second.finish(() => {
    second.git('add', 'package.json');
    second.git('update-index', '--chmod=+x', 'package.json');
    // Keep tree mode consistent on the subsequent full staging of the fixture.
    execFileSync('chmod', ['+x', join(second.git('rev-parse', '--show-toplevel'), 'package.json')]);
  });
  assert.deepEqual(proveHotfixFixBoundary(changedMode), {
    status: 'blocked',
    reason: 'hotfix_metadata_not_reproducible',
  });
});

test('rejects different contents in an otherwise valid metadata commit', (t) => {
  const f = fixture(t);
  const input = f.finish(() => f.write('package.json', '{"version":"1.2.5"}\n'));
  assert.deepEqual(proveHotfixFixBoundary(input), { status: 'blocked', reason: 'hotfix_metadata_not_reproducible' });
});

test('detects a workflow edit even when it is reverted before the reviewed tip', (t) => {
  const f = fixture(t);
  const path = '.forgejo/workflows/test.yaml';
  f.write(path, 'name: test\n');
  f.commit('temporary workflow change');
  f.git('rm', path);
  f.commit('remove workflow change');
  assert.deepEqual(proveHotfixFixBoundary(f.finish()), {
    status: 'blocked',
    reason: 'hotfix_fix_touches_protected_paths_or_is_empty',
  });
});

test('rejects a head that is not the direct child of the independently identified fix', (t) => {
  const f = fixture(t);
  const input = f.finish();
  f.write('README.md', 'another commit\n');
  const head = f.commit('different head');
  assert.deepEqual(proveHotfixFixBoundary({ ...input, reviewedSha: head }), {
    status: 'blocked',
    reason: 'hotfix_unverified_fix_history',
  });
});

test('the verified forward-port carries only the fix to a default branch with different metadata', (t) => {
  const f = fixture(t);
  const proof = f.finish();
  f.git('branch', 'reviewed', proof.reviewedSha);
  f.git('reset', '--hard', proof.baseSha);
  f.git('merge', '--no-ff', '-qm', 'release merge', 'reviewed');
  const mergedSha = f.git('rev-parse', 'HEAD');
  f.git('update-ref', 'refs/remotes/origin/release/1.2', mergedSha);
  f.git('checkout', '-qb', 'main', proof.baseSha);
  const mainPackage = '{"version":"2.0.0-rc.3"}\n';
  f.write('package.json', mainPackage);
  f.write('unrelated.txt', 'new feature\n');
  const defaultSha = f.commit('next release line');
  f.git('update-ref', 'refs/remotes/origin/main', defaultSha);
  const input = {
    directory: f.directory,
    pullNumber: 16,
    releaseBranch: 'release/1.2',
    defaultBranch: 'main',
    releaseBaseSha: proof.baseSha,
    approvedHeadSha: proof.reviewedSha,
    fixSha: proof.fixSha,
    expectedMetadata: proof.expectedMetadata,
    mergedSha,
    defaultSha,
  };
  const refs = f.git('show-ref');
  const result = prepareVerifiedHotfixForwardPort(input);
  assert.equal(result.status, 'planned');
  if (result.status !== 'planned') assert.fail();
  assert.equal(result.sourceSha, mergedSha);
  assert.equal(result.destinationSha, defaultSha);
  assert.match(result.patch, /diff --git a\/src\/fix.ts b\/src\/fix.ts/);
  assert.doesNotMatch(result.patch, /package(?:-lock)?\.json|openapi\.yaml|CHANGELOG\.md|unrelated\.txt/);
  assert.equal(f.git('show-ref'), refs);
  assert.equal(f.git('status', '--porcelain'), '');

  assert.deepEqual(prepareVerifiedHotfixForwardPort({ ...input, fixSha: proof.reviewedSha }), {
    status: 'blocked',
    reason: 'forward_port_fix_boundary_unverified',
  });
  const mail = join(f.directory, '.git', 'forward.patch');
  writeFileSync(mail, result.patch);
  f.git('am', mail);
  assert.equal(f.git('show', 'HEAD:package.json'), mainPackage.trim());
  assert.equal(f.git('show', 'HEAD:unrelated.txt'), 'new feature');
  assert.equal(f.git('show', 'HEAD:src/fix.ts'), 'after');
  const applied = f.git('rev-parse', 'HEAD');
  f.git('update-ref', 'refs/remotes/origin/main', applied);
  assert.deepEqual(prepareVerifiedHotfixForwardPort({ ...input, defaultSha: applied }), { status: 'already_applied' });

  f.git('reset', '--hard', defaultSha);
  f.write('src/fix.ts', 'another edit to the same line\n');
  const conflict = f.commit('same-line change');
  f.git('update-ref', 'refs/remotes/origin/main', conflict);
  assert.deepEqual(prepareVerifiedHotfixForwardPort({ ...input, defaultSha: conflict }), {
    status: 'blocked',
    reason: 'forward_port_conflict',
  });
  assert.equal(f.git('status', '--porcelain'), '');
  assert.equal(f.git('rev-parse', 'HEAD'), conflict);
});
