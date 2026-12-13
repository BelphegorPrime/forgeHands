import { execFileSync } from 'node:child_process';
import { buildRcProposalFiles } from '../src/release/rc-proposal-files.ts';
import { matchTag } from '../src/release/semver.ts';
import { resolveReleaseVersion } from '../src/release/version.ts';

const objectId = /^[a-f0-9]{40}$/;
const versionFiles = ['package.json', 'package-lock.json', 'openapi.yaml'];
const changelogPath = 'CHANGELOG.md';
const defaultBranch = 'refs/remotes/origin/master';

function plan([source, baseline, previousTag, ...rest]: string[]) {
  if (
    !objectId.test(source ?? '') ||
    !objectId.test(baseline ?? '') ||
    !matchTag(previousTag ?? '', 'v{version}') ||
    rest.length
  )
    return { status: 'blocked', reason: 'invalid_arguments' } as const;

  const git = (...args: string[]) =>
    execFileSync('git', args, {
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  if (
    git('rev-parse', '--verify', defaultBranch).trim() !== source ||
    git('rev-parse', '--verify', 'refs/tags/' + previousTag + '^{commit}').trim() !== baseline
  )
    return { status: 'blocked', reason: 'source_does_not_match_pinned_refs' } as const;
  git('merge-base', '--is-ancestor', baseline, source);

  const changedPaths = git(
    'diff',
    '--name-only',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--ignore-submodules=none',
    '-z',
    baseline,
    source,
    '--',
  )
    .split('\0')
    .filter(Boolean);
  const fields = git('log', '--max-count=1001', '-z', '--format=%H%x00%s', baseline + '..' + source).split('\0');
  if (fields.pop() !== '' || fields.length % 2 !== 0)
    return { status: 'blocked', reason: 'unreadable_release_range' } as const;
  const commits = [];
  for (let i = 0; i < fields.length; i += 2) commits.push({ sha: fields[i], subject: fields[i + 1] });

  const tags = git('tag', '--list').trim().split('\n').filter(Boolean);
  const next = resolveReleaseVersion({
    title: 'Release RC',
    body: 'bump: rc',
    tags,
    tagPattern: 'v{version}',
    prereleaseIdentifier: 'rc',
  });
  if (!next.ok || 'v' + next.previous !== previousTag)
    return { status: 'blocked', reason: 'release_baseline_not_current' } as const;

  const result = buildRcProposalFiles({
    previousTag,
    tag: next.tag,
    tagPattern: 'v{version}',
    prerelease: 'rc',
    versionFiles,
    changelogPath,
    files: new Map([...versionFiles, changelogPath].map((path) => [path, git('show', source + ':' + path)])),
    commits,
    releaseRelevantChanges: changedPaths.some(
      (path) => path !== 'README.md' && !/^(?:test|docs|docs-site)\//.test(path),
    ),
  });
  if (result.status === 'blocked') return result;
  return {
    ...result,
    files: Object.fromEntries(result.files),
    branch: 'release/rc/' + result.version,
    tag: next.tag,
    source,
  };
}

try {
  const result = plan(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result) + '\n');
  if (result.status === 'blocked') process.exitCode = 1;
} catch {
  process.stdout.write(JSON.stringify({ status: 'blocked', reason: 'unverified_git_evidence' }) + '\n');
  process.exitCode = 1;
}
