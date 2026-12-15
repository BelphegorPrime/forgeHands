import { decodeForgeRepositoryName, decodePositiveForgeNumber } from '../forge/payload-format.ts';
import type { Json } from '../types.ts';

export interface MergedPullEvent {
  repository: string;
  pullRequest: number;
  baseRef: string;
  mergeCommitSha: string;
  labels: string[];
  /** The account that performed the merge, lower case. */
  merger: string;
  /** Issues named by a closing keyword in the body. Only used to find the ticket to write to; the forge label decides. */
  closingIssues: number[];
}

const fullSha = /^[0-9a-f]{40}$/;
const closing = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d{1,9})\b/gi;
const maxBodyBytes = 64 * 1024;

/**
 * A pull request that was merged, as a trigger for release and hotfix tickets. Open or unmerged closes are not events of this kind.
 * Only the repository allowlist and the merge facts are read; the title and the body are never used to decide anything.
 */
export function normalizeMergedPull(payload: Json, allowedRepos: Set<string>): MergedPullEvent | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const body = payload as { action?: unknown; repository?: unknown; pull_request?: unknown; sender?: unknown };
  if (body.action !== 'closed') return null;
  const repo = decodeForgeRepositoryName((body.repository as { full_name?: unknown } | undefined)?.full_name);
  if (!repo.ok || !allowedRepos.has(repo.value.toLowerCase())) return null;
  const pr = body.pull_request as Record<string, unknown> | undefined;
  if (!pr || pr.merged !== true) return null;
  const number = decodePositiveForgeNumber(pr.number);
  const mergeCommitSha = typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha : '';
  const baseRef = (pr.base as { ref?: unknown } | undefined)?.ref;
  const merger = (body.sender as { login?: unknown } | undefined)?.login;
  if (!number.ok || !fullSha.test(mergeCommitSha) || typeof baseRef !== 'string' || typeof merger !== 'string')
    return null;
  const labels = Array.isArray(pr.labels)
    ? pr.labels
        .map((label) => (label as { name?: unknown } | null)?.name)
        .filter((name): name is string => typeof name === 'string')
    : [];
  const text = typeof pr.body === 'string' ? pr.body.slice(0, maxBodyBytes) : '';
  const closingIssues = [...new Set([...text.matchAll(closing)].map((match) => Number(match[1])))]
    .filter((issue) => Number.isSafeInteger(issue) && issue > 0)
    .slice(0, 5);
  return {
    repository: repo.value,
    pullRequest: number.value,
    baseRef,
    mergeCommitSha,
    labels,
    merger: merger.toLowerCase(),
    closingIssues,
  };
}
