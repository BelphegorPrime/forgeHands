import type { JobStore } from '../store/jobs.ts';
import type { Comment, Forge, Issue, PullRequest, Subject } from '../types/forge.ts';
import type { Job } from '../types.ts';
import { extendScopeFiles, parseScopeRequest } from './scope-request.ts';

type Discussion = { issue: Issue; pull: PullRequest | null };
// What the attribution reads need of a discussion: the numbers of its issue and pull request.
type Numbered = { issue: { number: number }; pull: { number: number } | null };
type ReadStore = Pick<JobStore, 'list' | 'listAttempts'>;
type Interval = { start: number; end: number };

const MAX_COMMENTS = 50;
const time = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
export const loginOf = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,254}$/i.test(value) ? value.toLowerCase() : undefined;
export const commentTime = (value: unknown): number =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
    ? Date.parse(value)
    : NaN;

function overlaps(start: number | null, end: number | null | undefined, window: Interval): boolean {
  if (!time(start) || (end != null && (!time(end) || end < start))) return true;
  return start <= window.end && (end == null || end >= window.start);
}

// Attempts outlive their jobs. A missing matching job means the old attempt's author cannot be verified.
export function ambiguousRun(
  store: ReadStore,
  job: Job,
  discussion: Numbered,
  login: string,
  window: Interval,
  now: number,
): boolean {
  const repository = job.event.repository.full_name.toLowerCase();
  const matches = (repo: string, issue: number | null, pull: number | null) =>
    repo.toLowerCase() === repository &&
    (issue === discussion.issue.number || (discussion.pull !== null && pull === discussion.pull.number));
  const jobs = store.list();
  const authors = new Map<string, Map<string, string | undefined>>();
  for (const other of jobs) {
    if (
      other === job ||
      !matches(other.event.repository.full_name, other.event.issue.number, other.event.pull_request?.number ?? null)
    )
      continue;
    if (other.started == null && !other.conversation_id) continue;
    const author = loginOf(other.scope_launch?.login);
    if (other.conversation_id) {
      let conversations = authors.get(other.key);
      if (!conversations) authors.set(other.key, (conversations = new Map()));
      conversations.set(other.conversation_id, conversations.has(other.conversation_id) ? undefined : author);
    }
    if (overlaps(other.started ?? NaN, other.finished, window) && (!author || author === login)) return true;
  }
  return store.listAttempts(now).some((attempt) => {
    if (attempt.jobKey === job.key && attempt.conversationId === job.conversation_id) return false;
    if (!matches(attempt.repository, attempt.issue, attempt.pullRequest)) return false;
    if (!overlaps(attempt.startedAt, attempt.finishedAt, window)) return false;
    const author = authors.get(attempt.jobKey)?.get(attempt.conversationId);
    return !author || author === login;
  });
}

// Read the discussion as the kind it is: GitLab keeps issue and merge request notes in separate id spaces, while Forgejo answers
// both kinds from the same numbered list. A forge without this completeness-exposing read cannot prove it saw everything.
export async function commentsOf(
  forge: Pick<Forge, 'listDiscussionPage'>,
  repo: string,
  subject: number,
  kind: Subject,
) {
  const page = await forge.listDiscussionPage?.(repo, subject, kind, MAX_COMMENTS, 1);
  return page?.hasMore === false && Array.isArray(page.comments) && page.comments.length <= MAX_COMMENTS
    ? page.comments
    : null;
}

export async function detectScopeHandback(
  job: Job,
  now: number,
  store: ReadStore,
  forge: Pick<Forge, 'listDiscussionPage'>,
  discussionFor: (job: Job) => Promise<Discussion | null>,
  sharedNamespace: boolean,
  acceptListedPaths = false,
): Promise<string[] | null> {
  const login = loginOf(job.scope_launch?.login);
  const conversation = job.conversation_id;
  const started = job.started;
  const finished = job.finished;
  if (
    !login ||
    !conversation ||
    !time(now) ||
    !time(started) ||
    !time(finished) ||
    started > finished ||
    finished > now
  )
    return null;
  try {
    const discussion = await discussionFor(job);
    if (!discussion || typeof discussion.issue.body !== 'string') return null;
    const window = { start: started, end: finished };
    const repository = job.event.repository.full_name;
    const [issue, pull] = await Promise.all([
      commentsOf(forge, repository, discussion.issue.number, 'issue'),
      discussion.pull ? commentsOf(forge, repository, discussion.pull.number, 'pull') : [],
    ]);
    if (
      !issue ||
      !pull ||
      job.conversation_id !== conversation ||
      job.started !== started ||
      job.finished !== finished ||
      loginOf(job.scope_launch?.login) !== login ||
      ambiguousRun(store, job, discussion, login, window, now)
    )
      return null;

    let report: string[] | null = null;
    const seen = new Map<string, Comment>();
    for (const [kind, comments] of [
      ['issue', issue],
      ['pull', pull],
    ] as const) {
      for (const comment of comments) {
        if (!comment || typeof comment.body !== 'string') return null;
        if (time(comment.id)) {
          // Forgejo numbers issues and pull requests together, so the same comment can come back from both reads and is counted once.
          // GitLab keeps them apart: equal ids are different notes and must never be merged.
          const key = sharedNamespace ? String(comment.id) : kind + ':' + comment.id;
          const previous = seen.get(key);
          if (previous) {
            if (
              previous.body !== comment.body ||
              previous.created_at !== comment.created_at ||
              previous.user?.login !== comment.user?.login
            )
              return null;
            continue;
          }
          seen.set(key, comment);
        }
        if (!comment.body.includes('Needs files:')) continue;
        const author = loginOf(comment.user?.login);
        if (author && author !== login) continue;
        const at = commentTime(comment.created_at);
        if (at < started || at > finished) continue;
        if (comment.body.length > 64_000) return null;
        const request = parseScopeRequest(comment.body);
        if (!request) continue;
        if (!author || !Number.isFinite(at) || !time(comment.id) || report) return null;
        report = request.paths;
      }
    }

    if (!report) return null;
    const extended = extendScopeFiles(discussion.issue.body, report);
    // Paths the ticket already lists ask for nothing new, except from a worker whose scope was already extended: that one still needs an answer.
    return extended !== null && (acceptListedPaths || extended !== discussion.issue.body) ? report : null;
  } catch {
    // Incomplete or unauthenticated evidence never changes a delivery decision.
    return null;
  }
}
