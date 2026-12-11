import type { AttemptRecord, MergeRecord, RevertRecord } from '../types.ts';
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
// directly or through a linked pull request.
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
  // A replay pushes the same revert record twice; keep the one with the highest `at`.
  const revertIndex = new Map<string, RevertRecord>();
  for (const record of jobs.reverts) {
    const dedupeKey = record.repository.toLowerCase() + '#' + record.number;
    const existing = revertIndex.get(dedupeKey);
    if (existing === undefined || record.at > existing.at) revertIndex.set(dedupeKey, record);
  }
  const seenMerges = new Set<string>();
  const latestMerge = new Map<string, MergeRecord>();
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
    const latest = latestMerge.get(outcome.key);
    if (
      latest === undefined ||
      merge.merged_at > latest.merged_at ||
      (merge.merged_at === latest.merged_at && merge.number > latest.number)
    ) {
      latestMerge.set(outcome.key, merge);
    }
  }
  // Revert records join the outcome by their `issue` field, and their original
  // PR joins pullRequests: it is a delivery PR, not a revert PR. A human merge has
  // no MergeRecord, so it never counts as the latest merge for `reverted`.
  for (const record of revertIndex.values()) {
    // A ticketless revert or REVERT_RETRIES=0 still supplies evidence for the
    // original PR but has no ticket of its own.
    if (!Number.isSafeInteger(record.issue) || record.issue < 1) continue;
    const outcome = outcomeFor(record.repository, record.issue);
    if (!outcome.pullRequests.includes(record.number)) outcome.pullRequests.push(record.number);
    if (record.reopened === true) outcome.reopened = true;
  }
  for (const content of [...outcomes.values()]) {
    const outcome = content as IssueOutcome;
    const latest = latestMerge.get(outcome.key);
    if (latest !== undefined) {
      if (typeof latest.reverted_by === 'number') {
        outcome.reverted = true;
      } else {
        const revert = revertIndex.get(outcome.repository.toLowerCase() + '#' + latest.number);
        if (
          revert !== undefined &&
          (revert.state === 'merged' || revert.state === 'handled') &&
          typeof revert.revert === 'number'
        ) {
          outcome.reverted = true;
        }
      }
    }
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
    // Revert-on-red was recorded with a synthetic issue number equal to the
    // original PR. Join it only through a proven PR link, never as a new issue.
    const mainRed = attempt.workflowKind === 'main_red';
    const pullRequest = attempt.pullRequest ?? (mainRed ? attempt.issue : null);
    if (!mainRed && attempt.issue != null && attempt.issue > 0) {
      outcomeFor(attempt.repository, attempt.issue).attemptIds.push(attemptId);
    } else if (pullRequest != null) {
      const repository = attempt.repository.toLowerCase();
      for (const outcome of outcomes.values()) {
        if (outcome.repository.toLowerCase() === repository && outcome.pullRequests.includes(pullRequest)) {
          outcome.attemptIds.push(attemptId);
          break;
        }
      }
    }
  }
  const result = [...outcomes.values()];
  const attempts = jobs.listAttempts(now);
  for (const outcome of result) {
    outcome.pullRequests = [...new Set(outcome.pullRequests)].sort((a, b) => a - b);
    outcome.attemptIds = [...new Set(outcome.attemptIds)].sort();
    outcome.verifiedCompletions = outcome.merged === true && outcome.reverted !== true ? 1 : 0;
    let best: AttemptRecord | null = null;
    for (const attempt of attempts) {
      if (attempt.repository.toLowerCase() !== outcome.repository.toLowerCase()) continue;
      if (attempt.pullRequest === null || !outcome.pullRequests.includes(attempt.pullRequest)) continue;
      if (attempt.reviewVerdict === null) continue;
      if (attempt.issue !== outcome.issue && attempt.issue !== null) continue;
      const id = attempt.jobKey + '|' + attempt.conversationId;
      if (
        best === null ||
        attempt.startedAt > best.startedAt ||
        (attempt.startedAt === best.startedAt && id > best.jobKey + '|' + best.conversationId)
      ) {
        best = attempt;
      }
    }
    outcome.reviewVerdict = best?.reviewVerdict ?? null;
  }
  result.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return result;
}
