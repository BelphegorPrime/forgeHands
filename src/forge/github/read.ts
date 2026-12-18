// Mapping of GitHub's REST answers into the shapes the core reads (see src/types/forge.ts). Pure functions: no request is made here,
// so the mapping is tested on recorded answers. A list that cannot be read completely throws, because a partial list must never look
// like a complete one.
import type { ChangedFile, Comment, CommitStatus, Issue, Label, PullRequest, Review } from '../../types/forge.ts';

export interface GhRef {
  ref: string;
  sha: string;
  repo?: { full_name?: string } | null;
}

export interface GhLabel {
  id: number;
  name: string;
}

export interface GhPull {
  number: number;
  title: string;
  body?: string | null;
  state: string;
  merged?: boolean;
  merged_at?: string | null;
  mergeable?: boolean | null;
  merge_commit_sha?: string | null;
  merged_by?: { login?: string } | null;
  updated_at: string;
  html_url?: string | null;
  user?: { login?: string } | null;
  head: GhRef;
  base: GhRef;
  labels?: GhLabel[];
}

export interface GhIssue {
  number: number;
  title?: string;
  body?: string | null;
  state: string;
  html_url?: string | null;
  comments?: number;
  labels?: GhLabel[];
  created_at?: string;
  closed_at?: string | null;
  pull_request?: unknown;
}

export interface GhComment {
  id?: number;
  html_url?: string;
  created_at: string;
  body?: string | null;
  user?: { login?: string } | null;
}

export interface GhLegacyStatus {
  context?: string;
  state?: string;
  description?: string | null;
  creator?: { login?: string } | null;
}

export interface GhCheckRun {
  name: string;
  status: string;
  conclusion: string | null;
}

// The title marker ForgeHands reads as work in progress (the same marker as on Forgejo; GitHub has no draft rule of its own here).
export const GITHUB_WIP = /^\s*(?:\[WIP\]|WIP:)\s*/i;

export function mapPull(pull: GhPull): PullRequest {
  const merged = pull.merged ?? Boolean(pull.merged_at);
  return {
    number: pull.number,
    title: pull.title,
    body: pull.body ?? '',
    state: pull.state,
    merged,
    // GitHub computes mergeability lazily: null means "not known yet", which the core reads as "does not say".
    mergeable: typeof pull.mergeable === 'boolean' ? pull.mergeable : undefined,
    merged_at: pull.merged_at ?? null,
    merge_commit_sha: pull.merge_commit_sha ?? null,
    merged_by: pull.merged_by ? { login: pull.merged_by.login } : null,
    updated_at: pull.updated_at,
    html_url: pull.html_url ?? null,
    user: { login: pull.user?.login },
    head: {
      ref: pull.head.ref,
      sha: pull.head.sha,
      repo: pull.head.repo ? { full_name: pull.head.repo.full_name } : null,
    },
    base: {
      ref: pull.base.ref,
      sha: pull.base.sha,
      repo: pull.base.repo ? { full_name: pull.base.repo.full_name } : null,
    },
    labels: (pull.labels ?? []).map(toLabel),
  };
}

export function mapIssue(issue: GhIssue): Issue {
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body ?? '',
    state: issue.state,
    html_url: issue.html_url ?? null,
    comments: issue.comments,
    labels: (issue.labels ?? []).map(toLabel),
    created_at: issue.created_at,
    closed_at: issue.closed_at ?? null,
    // GitHub sends a pull request as an issue with this field set; the core reads it the same way.
    pull_request: issue.pull_request ? {} : undefined,
  };
}

export function mapComment(comment: GhComment): Comment {
  return {
    id: comment.id,
    html_url: comment.html_url,
    created_at: comment.created_at,
    body: comment.body ?? '',
    user: { login: comment.user?.login },
  };
}

export interface GhReview {
  id: number;
  state: string;
  body?: string | null;
  commit_id?: string;
  user?: { login?: string } | null;
  submitted_at?: string;
  html_url?: string;
}

// GitHub's review states, named the way the core reads them (APPROVED, REQUEST_CHANGES, COMMENT); a dismissed review is also marked so.
const REVIEW_STATE: Record<string, string> = {
  APPROVED: 'APPROVED',
  CHANGES_REQUESTED: 'REQUEST_CHANGES',
  COMMENTED: 'COMMENT',
  DISMISSED: 'DISMISSED',
  PENDING: 'PENDING',
};

export function mapReview(review: GhReview): Review {
  const state = REVIEW_STATE[review.state] ?? review.state;
  return {
    id: review.id,
    state,
    body: review.body ?? '',
    commit_id: review.commit_id,
    user: { login: review.user?.login },
    submitted_at: review.submitted_at,
    dismissed: state === 'DISMISSED',
  };
}

export function mapLabel(label: GhLabel): Label {
  return toLabel(label);
}

function toLabel(label: GhLabel): Label {
  return { id: label.id, name: label.name };
}

export function mapChangedFile(file: { filename: string; previous_filename?: string }): ChangedFile {
  return file.previous_filename === undefined
    ? { filename: file.filename }
    : { filename: file.filename, previous_filename: file.previous_filename };
}

// The state of one legacy commit status, in the core's words.
function legacyState(state: string | undefined): string {
  if (state === 'success' || state === 'pending') return state;
  if (state === 'failure' || state === 'error') return 'failure';
  return 'pending';
}

// The state of one check run. A run that has not completed is pending; a run that completed with a conclusion other than success, neutral
// or skipped has failed (cancelled, timed out and action-required count as failures, not as pending).
export function checkRunState(run: GhCheckRun): string {
  if (run.status !== 'completed' || run.conclusion === null) return 'pending';
  if (run.conclusion === 'success' || run.conclusion === 'neutral' || run.conclusion === 'skipped') return 'success';
  return 'failure';
}

// The combined status of a commit from its legacy statuses and its check runs. GitHub Actions reports check runs, not legacy statuses, so
// both are read. A commit with neither is pending: a green run is then never assumed.
export function combinedStatus(sha: string, statuses: GhLegacyStatus[], checks: GhCheckRun[]): CommitStatus {
  const entries = [
    ...statuses.map((status) => ({
      context: status.context,
      status: legacyState(status.state),
      description: status.description ?? undefined,
      creator: status.creator ? { login: status.creator.login } : undefined,
    })),
    ...checks.map((run) => ({ context: run.name, status: checkRunState(run) })),
  ];
  const total = entries.length;
  let state = 'success';
  if (total === 0) state = 'pending';
  else if (entries.some((entry) => entry.status === 'failure' || entry.status === 'error')) state = 'failure';
  else if (entries.some((entry) => entry.status === 'pending')) state = 'pending';
  return { state, total_count: total, sha, statuses: entries };
}

// A list read in full: the pages are read until the forge says there is no later one. A page that cannot be read throws, and so does a
// list that is still not complete after `maxPages`.
export async function readAllPages<T>(
  readPage: (page: number) => Promise<{ items: T[]; next: boolean }>,
  maxPages: number,
  name: string,
): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const got = await readPage(page);
    items.push(...got.items);
    if (!got.next) return items;
  }
  throw new Error('github_list_incomplete ' + name);
}
