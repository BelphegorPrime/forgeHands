import { spawnSync } from 'node:child_process';

// A local, read-only input for RC proposal policy. The caller still supplies a trusted published baseline and head.
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;
const documentationOrTest = (path: string) => path === 'README.md' || /^(?:docs|docs-site|test)\//.test(path);

function readChanges([directory, baseline, head, ...extra]: string[]) {
  if (
    !directory ||
    !baseline ||
    !head ||
    extra.length ||
    !oid.test(baseline) ||
    !oid.test(head) ||
    baseline.length !== head.length
  )
    return blocked('invalid_arguments');

  const git = (...args: string[]) =>
    spawnSync('git', args, {
      cwd: directory,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_ALLOW_PROTOCOL: '',
        GIT_NO_LAZY_FETCH: '1',
        GIT_NO_REPLACE_OBJECTS: '1',
      },
      timeout: 10_000,
      maxBuffer: 8 * 1024 * 1024,
    });

  for (const id of [baseline, head]) {
    const verify = git('rev-parse', '--verify', id + '^{commit}');
    if (verify.status !== 0 || verify.stdout.trim() !== id) return blocked('unverified_commits');
  }
  const ancestry = git('merge-base', '--is-ancestor', baseline, head);
  if (ancestry.status !== 0) return blocked('unverified_ancestry');

  // Count both sides of moves; moving a runtime file into docs is still a runtime change.
  const diff = git(
    'diff',
    '--name-only',
    '-z',
    '--no-relative',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--ignore-submodules=none',
    baseline,
    head,
    '--',
  );
  if (diff.status !== 0 || (diff.stdout && !diff.stdout.endsWith('\0'))) return blocked('unreadable_diff');
  const paths = diff.stdout ? diff.stdout.slice(0, -1).split('\0') : [];
  return {
    status: 'observed',
    baselineSha: baseline,
    headSha: head,
    changedPathCount: paths.length,
    releaseRelevantChanges: paths.some((path) => !documentationOrTest(path)),
  } as const;
}

const result = readChanges(process.argv.slice(2));
process.stdout.write(JSON.stringify(result) + '\n');
if (result.status === 'blocked') process.exitCode = 1;
