import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildRcProposalFiles } from '../../src/release/rc-proposal-files.ts';

const versionFiles = ['package.json', 'package-lock.json', 'openapi.yaml'];
const changelogPath = 'CHANGELOG.md';
const files = new Map(
  [...versionFiles, changelogPath].map((path) => [
    path,
    readFileSync(new URL('../../' + path, import.meta.url), 'utf8'),
  ]),
);
const ver = JSON.parse(files.get('package.json') ?? '').version as string;
const next = ver.replace(/\.\d+$/, (n) => '.' + (Number(n.slice(1)) + 1));
const plan = {
  files,
  versionFiles,
  changelogPath,
  previousTag: 'v' + ver,
  tag: 'v' + next,
  tagPattern: 'v{version}',
  prerelease: 'rc',
  commits: [{ sha: 'a'.repeat(40), subject: 'fix: close #16, see [external](https://example.test)\n@user' }],
  releaseRelevantChanges: true,
};

test('a pinned RC range produces only configured version files and an append-only changelog', () => {
  const change = buildRcProposalFiles(plan);
  assert.equal(change.status, 'planned');
  assert.deepEqual([...change.files.keys()], [...versionFiles, changelogPath]);
  const pkg = JSON.parse(change.files.get('package.json') ?? '');
  const lock = JSON.parse(change.files.get('package-lock.json') ?? '');
  assert.equal(pkg.version, next);
  assert.equal(lock.version, next);
  assert.equal(lock.packages[''].version, next);
  assert.equal(
    change.files.get('openapi.yaml'),
    files.get('openapi.yaml')?.replace('  version: ' + ver + '\n', '  version: ' + next + '\n'),
  );
  const changelog = change.files.get(changelogPath) ?? '';
  assert.match(changelog, /- aaaaaaaaaaaa fix: close 16, see external/);
  assert.doesNotMatch(changelog.split('## ' + ver)[0], /[#@]16|https:\/\/example\.test|@user/);
  assert.ok(
    changelog.endsWith(
      files
        .get(changelogPath)
        ?.split('## ' + ver)
        .slice(1)
        .join('## ' + ver) ?? '',
    ),
  );
  assert.deepEqual(buildRcProposalFiles(plan), change);
});

test('docs-only or empty evidence cannot produce a release proposal', () => {
  for (const change of [{ releaseRelevantChanges: false }, { commits: [] }]) {
    assert.deepEqual(buildRcProposalFiles({ ...plan, ...change }), {
      status: 'blocked',
      reason: 'no_release_relevant_changes',
    });
  }
});

test('a published version cannot overwrite unrecognized, stale or unsafe release inputs', () => {
  assert.deepEqual(buildRcProposalFiles({ ...plan, versionFiles: ['.forgejo/workflows/ci.yaml'] }), {
    status: 'blocked',
    reason: 'invalid_release_paths',
  });
  const drift = new Map(files);
  drift.set('openapi.yaml', 'info:\n  version: 0.1.0\n');
  assert.deepEqual(buildRcProposalFiles({ ...plan, files: drift }), {
    status: 'blocked',
    reason: 'unsupported_or_stale_version_file',
  });
  assert.deepEqual(buildRcProposalFiles({ ...plan, commits: [...plan.commits, ...plan.commits] }), {
    status: 'blocked',
    reason: 'incomplete_release_range',
  });
});

test('the proposal CLI reads actual pinned Git refs and ignores uncommitted changes', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-proposal-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const cli = fileURLToPath(new URL('../../tools/rc-proposal-files.ts', import.meta.url));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const run = (source: string, baseline: string) => {
    const child = spawnSync(process.execPath, [cli, source, baseline, 'v' + ver], {
      cwd,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(child.stderr, '');
    return { exit: child.status, ...JSON.parse(child.stdout) };
  };
  git('init', '-q', '--initial-branch=master');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.com');
  for (const [path, content] of files) writeFileSync(join(cwd, path), content);
  git('add', '.');
  git('commit', '-qm', 'previous release');
  git('tag', 'v' + ver);
  const baseline = git('rev-parse', 'HEAD');
  mkdirSync(join(cwd, 'docs'));
  writeFileSync(join(cwd, 'docs', 'guide.md'), 'Updated documentation.\n');
  git('add', 'docs');
  git('commit', '-qm', 'docs: update the guide');
  const docs = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/master', docs);
  assert.deepEqual(run(docs, baseline), { exit: 1, status: 'blocked', reason: 'no_release_relevant_changes' });
  writeFileSync(join(cwd, 'feature.ts'), 'export const feature = true;\n');
  git('add', 'feature.ts');
  git('commit', '-qm', 'feat: add a feature');
  const source = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/master', source);
  writeFileSync(join(cwd, 'package.json'), '{}');
  const result = run(source, baseline);
  assert.equal(result.exit, 0, JSON.stringify(result));
  assert.equal(result.tag, 'v' + next);
  assert.equal(result.branch, 'release/rc/' + next);
  assert.equal(result.source, source);
  assert.ok(result.files['CHANGELOG.md'].includes(source.slice(0, 12) + ' feat: add a feature'));
  assert.equal(JSON.parse(result.files['package.json']).version, next);
  assert.deepEqual(run(docs, baseline), { exit: 1, status: 'blocked', reason: 'source_does_not_match_pinned_refs' });
});
