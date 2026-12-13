import { spawnSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { hotfixMetadataPaths, isProtectedHotfixPath, proveHotfixFixBoundary } from './hotfix-fix-boundary.ts';
import { buildHotfixPatchFiles } from './hotfix-patch-files.ts';
import { readHotfixWorker } from './hotfix-worker.ts';

const isSha = (value: string) => /^[0-9a-f]{40}$/.test(value) && /[1-9a-f]/.test(value);
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;

export function planHotfixFromGit(input: {
  /** A trusted, freshly fetched Git snapshot, never a path from a ticket or a command. */
  directory: string;
  binding: unknown;
  fixSha: string;
  /** Commit of the base tag, independently reverified from the published stable release. */
  publishedBaseSha: string;
  /** When supplied, verify that a landed/reviewed head includes the exact generated metadata. */
  reviewedSha?: string;
}) {
  const { directory, fixSha, reviewedSha, publishedBaseSha } = input;
  const binding = readHotfixWorker(input.binding);
  if (!binding || !isAbsolute(directory) || !isSha(fixSha) || (reviewedSha !== undefined && !isSha(reviewedSha)))
    return blocked('hotfix_invalid_patch_input');

  const git = (...args: string[]) =>
    spawnSync('git', args, {
      cwd: directory,
      timeout: 10_000,
      maxBuffer: 2_500_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        PATH: '/usr/bin:/bin',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
      },
    });
  const read = (...args: string[]) => {
    const result = git(...args);
    if (result.status !== 0) return null;
    const value = result.stdout.toString('utf8');
    return Buffer.from(value).equals(result.stdout) ? value : null;
  };
  const names = (...args: string[]) => {
    const value = read(...args);
    return value !== null && (!value || value.endsWith('\0')) ? value.split('\0').slice(0, -1) : null;
  };
  const { baseSha, baseTag, branch } = binding;
  const tip = read('rev-parse', '--verify', 'refs/remotes/origin/' + branch + '^{commit}')?.trim();
  const stable = read('rev-parse', '--verify', 'refs/tags/' + baseTag + '^{commit}')?.trim();
  if (
    !tip ||
    !stable ||
    !isSha(tip) ||
    stable !== publishedBaseSha ||
    (reviewedSha === undefined && tip !== baseSha) ||
    git('merge-base', '--is-ancestor', stable, baseSha).status !== 0 ||
    git('merge-base', '--is-ancestor', baseSha, fixSha).status !== 0 ||
    read('rev-list', '--merges', baseSha + '..' + fixSha) !== ''
  )
    return blocked('hotfix_unverified_patch_history');

  const range = baseSha + '..' + fixSha;
  const changes = names('log', '--format=', '--name-only', '--no-renames', '-z', range, '--');
  const net = names('diff', '--name-only', '--no-renames', '-z', baseSha, fixSha, '--');
  if (!changes || !net?.length || [...changes, ...net].some(isProtectedHotfixPath))
    return blocked('hotfix_patch_scope_invalid');

  const commits = names('log', '--reverse', '--max-count=1001', '--format=%H%x00%s', '-z', range, '--');
  if (!commits?.length || commits.length % 2 !== 0 || commits.length > 2000)
    return blocked('hotfix_patch_commit_list_unavailable');
  const fixCommits = [];
  for (let i = 0; i < commits.length; i += 2) fixCommits.push({ sha: commits[i], subject: commits[i + 1] });

  const baseFiles = new Map<string, string>();
  for (const path of hotfixMetadataPaths) {
    const entry = read('ls-tree', baseSha, '--', path);
    if (!entry?.startsWith('100644 blob ')) return blocked('hotfix_patch_file_unavailable');
    const contents = read('cat-file', 'blob', baseSha + ':' + path);
    if (contents === null) return blocked('hotfix_patch_file_unavailable');
    baseFiles.set(path, contents);
  }
  const plan = buildHotfixPatchFiles({ binding, baseFiles, fixCommits });
  if (plan.status !== 'planned') return plan;
  if (reviewedSha !== undefined) {
    const boundary = proveHotfixFixBoundary({ directory, baseSha, fixSha, reviewedSha, expectedMetadata: plan.files });
    if (boundary.status !== 'verified') return blocked('hotfix_patch_metadata_unverified');
  }
  return { ...plan, baseSha, fixSha } as const;
}
