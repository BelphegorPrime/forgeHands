import { spawnSync } from 'node:child_process';
import { isAbsolute } from 'node:path';

export const hotfixMetadataPaths = ['CHANGELOG.md', 'openapi.yaml', 'package-lock.json', 'package.json'] as const;
type Metadata = (typeof hotfixMetadataPaths)[number];

interface HotfixFixBoundary {
  /** Freshly fetched, trusted local Git snapshot. */
  directory: string;
  baseSha: string;
  fixSha: string;
  reviewedSha: string;
  /** Exact files rendered by the trusted release preparer, not supplied by the worker or the ticket. */
  expectedMetadata: Readonly<Record<Metadata, string>>;
}

const sha = (value: string) => /^[0-9a-f]{40}$/.test(value) && /[1-9a-f]/.test(value);
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;
const metadataPaths = new Set<string>(hotfixMetadataPaths);
export const isProtectedHotfixPath = (path: string) =>
  metadataPaths.has(path) || /^(?:\.(?:forgejo|github|gitea)\/|\.gitlab-ci\.ya?ml$)/i.test(path);

/** Prove the fix delta is separable from the deterministic metadata commit. Does not authorize a release. */
export function proveHotfixFixBoundary(input: HotfixFixBoundary) {
  const { directory, baseSha, fixSha, reviewedSha, expectedMetadata } = input;
  if (
    !isAbsolute(directory) ||
    ![baseSha, fixSha, reviewedSha].every(sha) ||
    new Set([baseSha, fixSha, reviewedSha]).size !== 3
  )
    return blocked('hotfix_invalid_fix_boundary');

  const git = (...args: string[]) =>
    spawnSync('git', args, {
      cwd: directory,
      encoding: 'buffer',
      timeout: 10_000,
      maxBuffer: 2_500_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        PATH: '/usr/bin:/bin',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_LAZY_FETCH: '1',
        GIT_NO_REPLACE_OBJECTS: '1',
      },
    });
  const read = (...args: string[]) => {
    const result = git(...args);
    return result.status === 0 ? result.stdout : null;
  };
  const names = (...args: string[]) => {
    const bytes = read(...args);
    if (!bytes) return null;
    const value = bytes.toString('utf8');
    // Reject undecodable filenames instead of losing their identity while checking protected paths.
    return Buffer.from(value).equals(bytes) && (!value || value.endsWith('\0')) ? value.split('\0').slice(0, -1) : null;
  };

  if (
    read('rev-list', '--parents', '-1', reviewedSha)?.toString().trim() !== reviewedSha + ' ' + fixSha ||
    git('merge-base', '--is-ancestor', baseSha, fixSha).status !== 0 ||
    read('rev-list', '--merges', baseSha + '..' + fixSha)?.length !== 0
  )
    return blocked('hotfix_unverified_fix_history');

  // Inspect *every* commit, not only net changes: a workflow briefly added then removed would evade a net diff.
  const touched = names('log', '--format=', '--name-only', '--no-renames', '-z', baseSha + '..' + fixSha, '--');
  const shipped = names('diff', '--name-only', '--no-renames', '-z', baseSha, fixSha, '--');
  if (!touched || !shipped?.length || [...touched, ...shipped].some(isProtectedHotfixPath))
    return blocked('hotfix_fix_touches_protected_paths_or_is_empty');

  const releasePaths = names('diff', '--name-only', '--no-renames', '-z', fixSha, reviewedSha, '--');
  if (releasePaths?.length !== metadataPaths.size || releasePaths.some((path) => !metadataPaths.has(path)))
    return blocked('hotfix_unexpected_metadata_paths');

  for (const path of hotfixMetadataPaths) {
    const expected = expectedMetadata[path];
    if (typeof expected !== 'string' || Buffer.byteLength(expected) > 2_000_000)
      return blocked('hotfix_metadata_not_reproducible');
    const before = read('ls-tree', fixSha, '--', path)?.toString();
    const after = read('ls-tree', reviewedSha, '--', path)?.toString();
    const contents = read('cat-file', 'blob', reviewedSha + ':' + path);
    if (
      !before?.startsWith('100644 blob ') ||
      !after?.startsWith('100644 blob ') ||
      !contents?.equals(Buffer.from(expected))
    )
      return blocked('hotfix_metadata_not_reproducible');
  }

  return { status: 'verified', baseSha, fixSha, reviewedSha } as const;
}
