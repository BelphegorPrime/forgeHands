import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../tools/rc-change-evidence.ts', import.meta.url));

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'fh-rc-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  const write = async (path: string, value: string) => {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), value);
  };
  const commit = (subject: string) => {
    git('add', '--all');
    git(
      '-c',
      'user.name=Release Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      subject,
    );
    return git('rev-parse', 'HEAD');
  };
  await write('README.md', 'First documentation\n');
  await write('src/feature.ts', 'one\n');
  const baseline = commit('fixture baseline');
  const run = (from: string, head: string, directory = dir) => {
    const result = spawnSync(process.execPath, [cli, directory, from, head], { encoding: 'utf8' });
    assert.equal(result.stderr, '');
    return { code: result.status, result: JSON.parse(result.stdout) };
  };
  return { dir, git, write, commit, baseline, run };
}

test('committed docs and tests are quiet; runtime changes are observed at the exact head', async (t) => {
  const { dir, git, write, commit, baseline, run } = await setup(t);
  await write('README.md', 'Updated documentation\n');
  await write('docs/space and\nnewline.md', 'guide\n');
  await write('test/feature.test.ts', 'a test\n');
  const docs = commit('docs and tests only');
  await write('src/uncommitted.ts', 'not in the selected commits\n');
  const dirtyState = git('status', '--porcelain');
  assert.deepEqual(run(baseline, docs), {
    code: 0,
    result: {
      status: 'observed',
      baselineSha: baseline,
      headSha: docs,
      changedPathCount: 3,
      releaseRelevantChanges: false,
    },
  });
  assert.equal(git('status', '--porcelain'), dirtyState);
  await rm(join(dir, 'src/uncommitted.ts'));
  await write('src/feature.ts', 'two\n');
  const runtime = commit('runtime change');
  assert.deepEqual(run(baseline, runtime, join(dir, 'docs')), {
    code: 0,
    result: {
      status: 'observed',
      baselineSha: baseline,
      headSha: runtime,
      changedPathCount: 4,
      releaseRelevantChanges: true,
    },
  });
  assert.equal(run(runtime, runtime).result.changedPathCount, 0);
});

test('moving out of runtime space and workflow edits are still release-relevant', async (t) => {
  const { dir, write, commit, baseline, run } = await setup(t);
  await write('docs/.keep', '');
  await rename(join(dir, 'src/feature.ts'), join(dir, 'docs/feature.ts'));
  const moved = commit('move runtime file');
  assert.equal(run(baseline, moved).result.releaseRelevantChanges, true);
  await write('.github/workflows/image.yaml', 'name: fixture\n');
  const workflow = commit('image workflow changes');
  assert.equal(run(moved, workflow).result.releaseRelevantChanges, true);
});

test('missing commits, symbolic refs and non-ancestor baselines fail closed', async (t) => {
  const { write, commit, baseline, run } = await setup(t);
  await write('README.md', 'Next state\n');
  const newer = commit('later commit');
  assert.deepEqual(run(baseline, 'HEAD'), { code: 1, result: { status: 'blocked', reason: 'invalid_arguments' } });
  assert.deepEqual(run(baseline, 'f'.repeat(40)), {
    code: 1,
    result: { status: 'blocked', reason: 'unverified_commits' },
  });
  assert.deepEqual(run(newer, baseline), { code: 1, result: { status: 'blocked', reason: 'unverified_ancestry' } });
});
