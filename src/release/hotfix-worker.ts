export const hotfixWorkerEvent = 'issue.hotfix-worker';

export interface HotfixWorkerBinding {
  repository: string;
  issue: number;
  commentId: number;
  authorizedBy: string;
  branch: string;
  baseSha: string;
}

/** Never reinterpret incomplete persisted hotfix metadata as an ordinary issue run. */
export function readHotfixWorker(value: unknown): HotfixWorkerBinding | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { repository, issue, commentId, authorizedBy, branch, baseSha } = value as Record<string, unknown>;
  if (
    typeof repository !== 'string' ||
    !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repository) ||
    typeof issue !== 'number' ||
    !Number.isSafeInteger(issue) ||
    issue <= 0 ||
    typeof commentId !== 'number' ||
    !Number.isSafeInteger(commentId) ||
    commentId <= 0 ||
    typeof authorizedBy !== 'string' ||
    !/^[a-z0-9_.-]+$/.test(authorizedBy) ||
    typeof branch !== 'string' ||
    !/^release\/(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(branch) ||
    typeof baseSha !== 'string' ||
    !/^[0-9a-f]{40}$/.test(baseSha) ||
    !/[1-9a-f]/.test(baseSha)
  )
    return null;
  return { repository, issue, commentId, authorizedBy, branch, baseSha };
}

export function hotfixWorkerRule(binding: HotfixWorkerBinding): string {
  const { branch, baseSha, issue } = binding;
  return [
    'Hotfix checkout and delivery (trusted rule):',
    'The only delivery target is ' + branch + ' at verified commit ' + baseSha + '.',
    'Fetch that branch from origin and verify its tip is exactly that commit. If not, stop before changes.',
    'For new work create ai/issue-' + issue + ' starting from that exact commit, not the repository default branch.',
    'Open or reuse a PR into ' +
      branch +
      ' only. Stop if existing work targets another branch or does not descend from the verified commit.',
    'Implement only the bug fix and its regression test. Never push to the release branch, change tags, publish, or merge.',
  ].join('\n');
}
