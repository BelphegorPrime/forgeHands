import { agentBranch } from '../../utils/bot-rules.ts';
import type { HotfixWorkerBinding } from '../../types/contracts.ts';
import { matchTag } from '../semver.ts';

export const hotfixWorkerEvent = 'issue.hotfix-worker';

// The binding shape is in the shared contracts; re-exported for the importers.
export type { HotfixWorkerBinding } from '../../types/contracts.ts';

/** Never reinterpret incomplete persisted hotfix metadata as an ordinary issue run. */
export function readHotfixWorker(value: unknown): HotfixWorkerBinding | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { origin, repository, issue, commentId, authorizedBy, branch, baseSha, baseTag, nextVersion } = value as Record<
    string,
    unknown
  >;
  if (
    typeof origin !== 'string' ||
    !/^https:\/\/[a-z0-9.-]+(:[1-9][0-9]{0,4})?$/.test(origin) ||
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
  if (typeof baseTag !== 'string' || typeof nextVersion !== 'string') return null;
  const stable = matchTag(baseTag, 'v{version}');
  if (
    !stable ||
    stable.prerelease.length !== 0 ||
    stable.patch >= Number.MAX_SAFE_INTEGER ||
    branch !== 'release/' + stable.major + '.' + stable.minor ||
    nextVersion !== stable.major + '.' + stable.minor + '.' + (stable.patch + 1)
  )
    return null;
  return { origin, repository, issue, commentId, authorizedBy, branch, baseSha, baseTag, nextVersion };
}

export function hotfixWorkerRule(binding: HotfixWorkerBinding): string {
  const { branch, baseSha, baseTag, nextVersion, issue } = binding;
  return [
    'Hotfix checkout and delivery (trusted rule):',
    'The only delivery target is ' + branch + ' at verified commit ' + baseSha + '.',
    'Fetch that branch from origin and verify its tip is exactly that commit. If not, stop before changes.',
    'For new work create ' +
      agentBranch(issue) +
      ' starting from that exact commit, not the repository default branch.',
    'Open or reuse a PR into ' +
      branch +
      ' only. Stop if existing work targets another branch or does not descend from the verified commit.',
    'The pinned stable tag is ' + baseTag + '; the separate release procedure may publish only v' + nextVersion + '.',
    'Do not change release metadata or prepare a release yourself.',
    'Implement only the bug fix and its regression test. Never push to the release branch, change tags, publish, or merge.',
  ].join('\n');
}

/** Undefined is unrelated; null is a recognized hotfix with invalid or ambiguous persisted evidence. */
export function storedHotfixForPull(
  jobs: readonly import('../../types.ts').Job[],
  repository: string,
  headRef: string,
): HotfixWorkerBinding | null | undefined {
  const match = /^ai\/issue-([1-9]\d*)$/.exec(headRef);
  if (!match) return undefined;
  const issue = Number(match[1]);
  const candidates = jobs.filter(
    (job) =>
      (job.event.type === hotfixWorkerEvent || Object.hasOwn(job, 'hotfixWorker')) &&
      job.event.issue.number === issue &&
      job.event.repository.full_name.toLowerCase() === repository.toLowerCase(),
  );
  if (!candidates.length) return undefined;
  if (candidates.length !== 1) return null;
  const binding = readHotfixWorker(candidates[0].hotfixWorker);
  return binding?.repository === repository.toLowerCase() && binding.issue === issue ? binding : null;
}

export function hotfixPullMatches(
  binding: HotfixWorkerBinding,
  pull: import('../../types/forge.ts').PullRequest,
  number: number,
  sha: string,
): boolean {
  return (
    pull?.number === number &&
    pull.state === 'open' &&
    !pull.merged &&
    pull.head?.ref === agentBranch(binding.issue) &&
    pull.head?.repo?.full_name?.toLowerCase() === binding.repository &&
    /^[0-9a-f]{40}$/.test(sha) &&
    pull.head?.sha === sha &&
    pull.base?.ref === binding.branch &&
    pull.base?.sha === binding.baseSha
  );
}
