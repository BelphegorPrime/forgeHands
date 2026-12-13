import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planHotfixFromGit } from './hotfix-patch-from-git.ts';

const blocked = { status: 'blocked', reason: 'hotfix_metadata_commit_failed' } as const;

export function createHotfixMetadataCommit(input: Omit<Parameters<typeof planHotfixFromGit>[0], 'reviewedSha'>) {
  // Do not accept reviewedSha from a runtime caller: preparation requires the base ref to still be current.
  const snapshot = {
    directory: input.directory,
    binding: input.binding,
    fixSha: input.fixSha,
    publishedBaseSha: input.publishedBaseSha,
  };
  const plan = planHotfixFromGit(snapshot);
  if (plan.status !== 'planned') return plan;
  // Build just Git objects. This function never changes the checkout, index, refs, or remote.
  const temp = mkdtempSync(join(tmpdir(), 'forgehands-hotfix-index-'));
  try {
    const git = (args: string[], stdin?: string, date?: string) => {
      const result = spawnSync('git', ['-c', 'commit.gpgSign=false', ...args], {
        cwd: snapshot.directory,
        input: stdin,
        timeout: 10_000,
        maxBuffer: 2_500_000,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: {
          PATH: '/usr/bin:/bin',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_NO_LAZY_FETCH: '1',
          GIT_ALLOW_PROTOCOL: '',
          GIT_INDEX_FILE: join(temp, 'index'),
          GIT_AUTHOR_NAME: 'ForgeHands Release',
          GIT_AUTHOR_EMAIL: 'release@forgehands.invalid',
          GIT_COMMITTER_NAME: 'ForgeHands Release',
          GIT_COMMITTER_EMAIL: 'release@forgehands.invalid',
          ...(date === undefined ? {} : { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
        },
      });
      return result.status === 0 ? result.stdout.toString('utf8').trim() : null;
    };
    const isSha = (value: string | null): value is string => value !== null && /^[0-9a-f]{40}$/.test(value);
    const timestamp = git(['show', '-s', '--format=%ct', plan.fixSha]);
    if (timestamp === null || !/^[1-9][0-9]{0,11}$/.test(timestamp)) return blocked;
    if (git(['read-tree', plan.fixSha]) === null) return blocked;
    for (const [file, contents] of Object.entries(plan.files)) {
      const blob = git(['hash-object', '-w', '--stdin'], contents);
      if (!isSha(blob) || git(['update-index', '--add', '--cacheinfo', '100644', blob, file]) === null) return blocked;
    }
    const tree = git(['write-tree']);
    if (!isSha(tree)) return blocked;
    const commit = git(
      ['commit-tree', tree, '-p', plan.fixSha, '-m', 'chore(release): prepare ' + plan.tag],
      undefined,
      '@' + timestamp + ' +0000',
    );
    if (!isSha(commit)) return blocked;
    if (planHotfixFromGit(snapshot).status !== 'planned') return blocked;
    if (planHotfixFromGit({ ...snapshot, reviewedSha: commit }).status !== 'planned') return blocked;
    return { status: 'prepared', commit, plan } as const;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
