import type { JobStore } from '../store/jobs.ts';

export interface IssueOutcome {
  key: string;
  repository: string;
  issue: number;
  pullRequests: number[];
  attemptIds: string[];
  reviewVerdict: 'approved' | 'changes_requested' | 'blocked' | 'no_verdict' | null;
  merged: boolean | null;
  mergedAt: number | null;
  reverted: boolean | null;
  reopened: boolean | null;
  verifiedCompletions: 0 | 1;
}

// Group recorded facts into one outcome per issue. Merges link an issue only
// through their ai/issue-<n> branch (ai/revert-<n> is never a delivery), a
// human merge is known only from the ticket job, and attempts join an issue
// directly or through a linked pull request. Review, revert and reopen facts
// fill their fields in later slices, so they stay null here.
export function attemptOutcomes(jobs: JobStore, now: number): IssueOutcome[] {
  const outcomes = new Map<string, IssueOutcome>();
  const outcomeFor = (repository: string, issue: number): IssueOutcome => {
    const key = repository.toLowerCase() + '#' + issue;
    let outcome = outcomes.get(key);
    if (!outcome) {
      outcome = {
        key,
        repository,
        issue,
        pullRequests: [],
        attemptIds: [],
        reviewVerdict: null,
        merged: null,
        mergedAt: null,
        reverted: null,
        reopened: null,
        verifiedCompletions: 0,
      };
      outcomes.set(key, outcome);
    }
    return outcome;
  };
  const markMerged = (outcome: IssueOutcome, at: number): void => {
    outcome.merged = true;
    outcome.mergedAt = outcome.mergedAt === null ? at : Math.max(outcome.mergedAt, at);
  };

  const seenMerges = new Set<string>();
  for (const merge of jobs.merges) {
    const dedupeKey = merge.repository.toLowerCase() + '#' + merge.number;
    if (seenMerges.has(dedupeKey)) continue;
    seenMerges.add(dedupeKey);
    if (/^ai\/revert-\d+$/.test(merge.branch)) continue;
    const match = /^ai\/issue-(\d+)$/.exec(merge.branch);
    if (!match) continue;
    const outcome = outcomeFor(merge.repository, Number(match[1]));
    outcome.pullRequests.push(merge.number);
    markMerged(outcome, merge.merged_at);
  }

  // A human merge has no MergeRecord; the ticket job is the only fact.
  for (const job of jobs.list()) {
    if (job.merged_by !== 'human' || typeof job.merged_at !== 'number') continue;
    const match = /^(.+)#(\d+):/.exec(job.key);
    if (!match) continue;
    markMerged(outcomeFor(match[1] as string, Number(match[2])), job.merged_at);
  }

  for (const attempt of jobs.listAttempts(now)) {
    const attemptId = attempt.jobKey + '|' + attempt.conversationId;
    if (attempt.issue != null) {
      outcomeFor(attempt.repository, attempt.issue).attemptIds.push(attemptId);
    } else if (attempt.pullRequest != null) {
      const repository = attempt.repository.toLowerCase();
      for (const outcome of outcomes.values()) {
        if (outcome.repository.toLowerCase() === repository && outcome.pullRequests.includes(attempt.pullRequest)) {
          outcome.attemptIds.push(attemptId);
          break;
        }
      }
    }
  }

  const result = [...outcomes.values()];
  for (const outcome of result) {
    outcome.pullRequests = [...new Set(outcome.pullRequests)].sort((a, b) => a - b);
    outcome.attemptIds = [...new Set(outcome.attemptIds)].sort();
    outcome.verifiedCompletions = outcome.merged ? 1 : 0;
  }
  result.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return result;
}
