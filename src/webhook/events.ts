import {
  decodeForgeCommitPrefix,
  decodeForgejoLabelSnapshot,
  decodeForgeRepositoryName,
  decodePositiveForgeNumber,
} from '../forge/payload-format.ts';
import type { NormalizeOptions } from '../types/contracts.ts';
import type {
  BodyEditEvent,
  BranchPushEvent,
  ForgeEvent,
  Json,
  NormalizedEvent,
  PushEvent,
  ReleasePushEvent,
} from '../types.ts';
import { isBotPull, issueOfBranch, pullBranch, RELEASE_BRANCH, REVERT_BRANCH } from '../utils/bot-rules.ts';
import { decodeJsonText } from '../utils/json-decoder.ts';

export type { NormalizeOptions } from '../types/contracts.ts';

function allowedName(value: unknown, allowedRepos: Set<string>): string | null {
  const name = decodeForgeRepositoryName(value);
  return name.ok && allowedRepos.has(name.value.toLowerCase()) ? name.value : null;
}

function labelNames(value: unknown): string[] {
  const decoded = decodeForgejoLabelSnapshot(value);
  return decoded.ok ? decoded.value.names : [];
}

// Keep the bridge intentionally small. Agent execution and git writes belong in OpenHands.
// `labels` are the trigger labels in priority order; the first one that applies wins.
// With `labelEvents`, a label change on an existing issue is accepted too. Forgejo reports it as an `issues` event with
// action `label_updated` (captured from a real instance; `issue_label` is accepted as well). It carries the current
// labels but not which one was added, so the event is flagged and the dispatcher must not start a second run.
export function normalizeEvent(
  event: unknown,
  payload: Json,
  allowedRepos: Set<string>,
  labels: string[] = ['ai:ready'],
  {
    labelEvents = false,
    prLabels = [],
    ci = {},
    approved = '',
    pushes = false,
    branchPushes = false,
    reviews = false,
    bots,
    comments,
    reviewEpicComments = false,
    humanReviews,
    previousLabels,
  }: NormalizeOptions = {},
): NormalizedEvent | null {
  if (event === 'push')
    return (
      (pushes ? normalizePush(payload, allowedRepos) : null) ??
      (branchPushes ? normalizeBranchPush(payload, allowedRepos, bots) : null)
    );
  if (event === 'issue_comment')
    return comments || reviewEpicComments
      ? normalizeComment(payload, allowedRepos, comments?.human, reviewEpicComments)
      : null;
  if (event === 'pull_request' && payload?.action === 'edited') return normalizeBodyEdit(payload, allowedRepos);
  if (event === 'pull_request' && branchPushes && HEAD_ACTIONS.has(String(payload?.action)))
    return normalizeBranchPull(payload, allowedRepos, bots);
  // The review verdict is the forge's own (VERDICT_SOURCE review or both); a comment review is no verdict and is not an event there.
  if (reviews && REVIEW_EVENTS[String(event)] && REVIEW_EVENTS[String(event)] !== 'comment')
    return normalizeReview(String(event), payload, allowedRepos, bots);
  // Comment mode with HUMAN_LOGIN: only the reviews of HUMAN_LOGIN are events, whatever their verdict (see the dispatcher).
  if (humanReviews && REVIEW_EVENTS[String(event)])
    return normalizeReview(String(event), payload, allowedRepos, bots, humanReviews.human);
  if (event === 'pull_request')
    return normalizePullRequest(payload, allowedRepos, prLabels, approved, bots, previousLabels);
  if (event === 'issues' && payload?.action === 'closed') return normalizeClosed(payload, allowedRepos);
  if (event === 'action_run_failure' || event === 'action_run_success')
    return normalizeCiRun(event, payload, allowedRepos, ci, bots);
  if ((event !== 'issues' && event !== 'issue_label') || !payload || typeof payload !== 'object') return null;
  const isLabelEvent = labelEvents && (event === 'issue_label' || payload.action === 'label_updated');
  if (event === 'issue_label' && !isLabelEvent) return null;
  const fullName = allowedName(payload.repository?.full_name, allowedRepos);
  if (fullName === null) return null;
  const issue = payload.issue;
  if (!issue || !decodePositiveForgeNumber(issue.number).ok) return null;
  if (isLabelEvent ? payload.action !== 'label_updated' : payload.action !== 'opened' && payload.action !== 'labeled')
    return null;
  const present = labelNames(issue.labels);
  const triggers = [...labels];
  let matched: string | undefined;
  if (isLabelEvent) {
    matched = triggers.find((name) => present.includes(name));
  } else if (payload.action === 'labeled') {
    // Only the addition of a trigger label may trigger a "labeled" event.
    const added = payload.label?.name;
    matched = triggers.includes(added) && present.includes(added) ? added : undefined;
  } else {
    matched = triggers.find((name) => present.includes(name));
  }
  if (!matched) return null;
  return {
    type: isLabelEvent ? 'issues.labeled' : 'issues.' + payload.action,
    source: 'forgejo',
    action: isLabelEvent ? 'labeled' : payload.action,
    ...(isLabelEvent ? { label_event: true } : {}),
    ...(!isLabelEvent && payload.action === 'labeled' && matched ? { native_label_added: matched } : {}),
    label: matched,
    repository: {
      full_name: fullName,
      clone_url: payload.repository.clone_url || null,
      html_url: payload.repository.html_url || null,
      default_branch: payload.repository.default_branch || null,
    },
    issue: {
      number: issue.number,
      title: String(issue.title || '').slice(0, 1000),
      body: String(issue.body || '').slice(0, 50000),
      html_url: issue.html_url || null,
      comments: Number.isSafeInteger(issue.comments) && issue.comments > 0 ? issue.comments : 0,
      labels: present,
    },
    sender: { login: payload.sender?.login || null },
  };
}

// Forgejo sends a review as an event of its own. Its code (modules/webhook/type.go) names the types pull_request_review_approved and
// pull_request_review_rejected (what the payload's `review.type` carries); the delivery header may carry the mapped names
// pull_request_approved / pull_request_rejected instead (HookEventType.Event()), so both spellings are accepted. A review comment
// (pull_request_review_comment) is read only for the reviews of HUMAN_LOGIN in comment mode.
const REVIEW_EVENTS: Record<string, 'approved' | 'rejected' | 'comment'> = {
  pull_request_review_approved: 'approved',
  pull_request_approved: 'approved',
  pull_request_review_rejected: 'rejected',
  pull_request_rejected: 'rejected',
  pull_request_review_comment: 'comment',
};

// A native review of the pull request of an agent issue (or of a bot). The event is only a trigger: what it says is checked against the
// reviews as Forgejo has them (Merger.reviewOf), never taken from the payload. With `human` (comment mode, HUMAN_LOGIN) only a
// review written by that login counts; its id and commit are kept so that one review starts one round (Dispatcher.onHumanReview).
function normalizeReview(
  event: string,
  payload: Json,
  allowedRepos: Set<string>,
  bots?: NormalizeOptions['bots'],
  human?: string,
): ForgeEvent | null {
  const pr = payload?.pull_request;
  if (!pr || typeof pr !== 'object') return null;
  const fullName = allowedName(payload.repository?.full_name, allowedRepos);
  if (fullName === null) return null;
  if (!decodePositiveForgeNumber(pr.number).ok || pr.state !== 'open' || pr.merged) return null;
  const ticket = issueOfBranch(pullBranch(pr));
  const bot = ticket === null && !!bots && isBotPull(bots, pr, fullName);
  const issueNumber = bot ? pr.number : (ticket ?? 0);
  if (!decodePositiveForgeNumber(issueNumber).ok) return null;
  const present = labelNames(pr.labels);
  const verdict = REVIEW_EVENTS[event];
  const reviewer = payload.sender?.login || null;
  if (human !== undefined && String(reviewer || '').toLowerCase() !== human.toLowerCase()) return null;
  // Forgejo's payload is not documented field by field for reviews: the id is taken when it is a number, else left out.
  const reviewId = /^\d{1,18}$/.test(String(payload.review?.id ?? '')) ? String(payload.review.id) : undefined;
  return {
    type: 'pull_request.review_' + verdict,
    source: 'forgejo',
    action: 'reviewed',
    ...(bot ? { bot: true } : {}),
    repository: {
      full_name: fullName,
      clone_url: payload.repository.clone_url || null,
      html_url: payload.repository.html_url || null,
      default_branch: payload.repository.default_branch || null,
    },
    issue: {
      number: issueNumber,
      title: String(pr.title || '').slice(0, 1000),
      body: String(pr.body || '').slice(0, 50000),
      html_url: pr.html_url || null,
      comments: Number.isSafeInteger(pr.comments) && pr.comments > 0 ? pr.comments : 0,
      labels: present,
    },
    pull_request: { number: pr.number, head_ref: pullBranch(pr), html_url: pr.html_url || null },
    review: {
      reviewer,
      ...(human !== undefined
        ? { human: true, ...(reviewId ? { id: reviewId } : {}), commit: String(pr.head.sha || '') }
        : {}),
    },
    sender: { login: reviewer },
  };
}

// A label on the pull request of an agent issue (branch ai/issue-<n>) starts a follow-up round for that issue. As with issues,
// Forgejo reports a label change as action `label_updated` with the current labels only, so the event is flagged and the
// dispatcher compares it with the labels it saw before. `labeled` (with the added label) is accepted as well.
function normalizePullRequest(
  payload: Json,
  allowedRepos: Set<string>,
  labels: string[],
  approved: string,
  bots?: NormalizeOptions['bots'],
  previousLabels?: string[] | null,
): ForgeEvent | null {
  const pr = payload?.pull_request;
  if (!pr || typeof pr !== 'object' || (!labels.length && !approved)) return null;
  if (payload.action !== 'label_updated' && payload.action !== 'labeled') return null;
  const fullName = allowedName(payload.repository?.full_name, allowedRepos);
  if (fullName === null) return null;
  if (!decodePositiveForgeNumber(pr.number).ok || pr.state !== 'open' || pr.merged) return null;
  const ticket = issueOfBranch(pullBranch(pr));
  // A dependency bot's pull request has no ticket: it stands for itself. It takes part in rounds only when BOT_FIX_ROUNDS allows them.
  const bot = ticket === null && !!bots && isBotPull(bots, pr, fullName);
  const issueNumber = bot ? pr.number : (ticket ?? 0);
  if (!decodePositiveForgeNumber(issueNumber).ok) return null;
  if (bot && !bots!.fixRounds) labels = [];
  const present = labelNames(pr.labels);
  const isLabelEvent = payload.action === 'label_updated';
  let matched: string | undefined;
  let type = 'pull_request.labeled';
  // A label change does not say which label was added. The approval is the event when it was added just now (the label memory knows the
  // labels before): a stale round label (a leftover changes label) must not hide it, or nothing merges the approved pull request.
  const approvalAdded =
    isLabelEvent &&
    !!approved &&
    present.includes(approved) &&
    Array.isArray(previousLabels) &&
    !previousLabels.includes(approved);
  if (approvalAdded) {
    matched = approved;
    type = 'pull_request.approved';
  } else if (isLabelEvent) matched = labels.find((name) => present.includes(name));
  else
    matched =
      labels.includes(payload.label?.name) && present.includes(payload.label.name) ? payload.label.name : undefined;
  // The approval label asks ForgeHands to merge (a round label takes precedence when both are there).
  if (!matched && approved) {
    if (isLabelEvent ? present.includes(approved) : payload.label?.name === approved && present.includes(approved)) {
      matched = approved;
      type = 'pull_request.approved';
    }
  }
  if (!matched) return null;
  return {
    type,
    source: 'forgejo',
    action: 'labeled',
    ...(isLabelEvent ? { label_event: true } : {}),
    ...(bot ? { bot: true } : {}),
    label: matched,
    repository: {
      full_name: fullName,
      clone_url: payload.repository.clone_url || null,
      html_url: payload.repository.html_url || null,
      default_branch: payload.repository.default_branch || null,
    },
    // The issue the pull request belongs to; the title and body are those of the pull request.
    issue: {
      number: issueNumber,
      title: String(pr.title || '').slice(0, 1000),
      body: String(pr.body || '').slice(0, 50000),
      html_url: pr.html_url || null,
      comments: Number.isSafeInteger(pr.comments) && pr.comments > 0 ? pr.comments : 0,
      labels: present,
    },
    pull_request: { number: pr.number, head_ref: pullBranch(pr), html_url: pr.html_url || null },
    sender: { login: payload.sender?.login || null },
  };
}

// A finished Forgejo Actions run of a pull request of an agent issue. Forgejo sends one event per workflow run (header
// `action_run_failure` or `action_run_success`); `run.event_payload` is the pull request payload that started the run as a
// JSON string. `ci.failure` and `ci.success` are the route names that handle each outcome (absent: not handled).
function normalizeCiRun(
  event: string,
  payload: Json,
  allowedRepos: Set<string>,
  ci: NormalizeOptions['ci'] = {},
  bots?: NormalizeOptions['bots'],
): ForgeEvent | null {
  const label = event === 'action_run_failure' ? ci.failure : ci.success;
  const run = payload?.run;
  if (event === 'action_run_failure' && run && typeof run === 'object' && run.event === 'push')
    return normalizeMainFailure(payload, allowedRepos, ci);
  if (
    !label ||
    !run ||
    typeof run !== 'object' ||
    run.event !== 'pull_request' ||
    typeof run.event_payload !== 'string'
  )
    return null;
  // Forgejo also sends `action_run_failure` for a run that was cancelled (a newer push replaced it) or skipped: not a failure.
  if (run.status !== (event === 'action_run_failure' ? 'failure' : 'success')) return null;
  const fullName = allowedName(run.repository?.full_name, allowedRepos);
  if (fullName === null) return null;
  const decoded = decodeJsonText(run.event_payload);
  if (!decoded.ok) return null;
  const data: Json = decoded.value;
  const pr = data?.pull_request;
  if (!pr || !decodePositiveForgeNumber(pr.number).ok || pr.state !== 'open' || pr.merged) return null;
  const ticket = issueOfBranch(pullBranch(pr));
  const bot = ticket === null && !!bots && isBotPull(bots, pr, fullName);
  // A red commit of a bot's pull request is only worth a fix round when BOT_FIX_ROUNDS asks for it.
  if (bot && event === 'action_run_failure' && !bots!.fixRounds) return null;
  const issueNumber = bot ? pr.number : (ticket ?? 0);
  if (!decodePositiveForgeNumber(issueNumber).ok || typeof run.commit_sha !== 'string' || !run.commit_sha) return null;
  return {
    type: 'ci.' + (event === 'action_run_failure' ? 'failure' : 'success'),
    source: 'forgejo',
    action: event,
    ...(bot ? { bot: true } : {}),
    label,
    repository: {
      full_name: fullName,
      clone_url: run.repository.clone_url || null,
      html_url: run.repository.html_url || null,
      default_branch: run.repository.default_branch || null,
    },
    issue: {
      number: issueNumber,
      title: String(pr.title || '').slice(0, 1000),
      body: String(pr.body || '').slice(0, 50000),
      html_url: pr.html_url || null,
      comments: Number.isSafeInteger(pr.comments) && pr.comments > 0 ? pr.comments : 0,
      labels: [],
    },
    pull_request: { number: pr.number, head_ref: pullBranch(pr), html_url: pr.html_url || null },
    ci: {
      run_id: run.id ?? null,
      workflow: String(run.workflow_id || ''),
      commit_sha: run.commit_sha,
      status: String(run.status || ''),
      html_url: run.html_url || null,
    },
    sender: { login: run.trigger_user?.login || null },
  };
}

// A failed run of a push to the default branch or to a release branch (REVERT_ON_RED). The commit may be a merge ForgeHands made: the dispatcher
// looks it up in its ledger, under the branch the run observed, so this only says what happened there. Anything else (another branch, a run
// that is not a failure) is ignored.
function normalizeMainFailure(
  payload: Json,
  allowedRepos: Set<string>,
  ci: NonNullable<NormalizeOptions['ci']>,
): ForgeEvent | null {
  const run = payload.run;
  if (!ci.revertOnRed || run.status !== 'failure' || typeof run.event_payload !== 'string') return null;
  const fullName = allowedName(run.repository?.full_name, allowedRepos);
  const defaultBranch = run.repository?.default_branch;
  if (fullName === null || typeof defaultBranch !== 'string' || !defaultBranch) return null;
  const decoded = decodeJsonText(run.event_payload);
  if (!decoded.ok) return null;
  const data: Json = decoded.value;
  // A release branch is judged like the default branch: a merge ForgeHands made into it is reverted on it. Any other branch is ignored.
  const ref =
    typeof data?.ref === 'string' && data.ref.startsWith('refs/heads/') ? data.ref.slice('refs/heads/'.length) : '';
  if (ref !== defaultBranch && !RELEASE_BRANCH.test(ref)) return null;
  if (typeof run.commit_sha !== 'string' || !/^[0-9a-f]{40,64}$/i.test(run.commit_sha)) return null;
  return {
    type: 'ci.main_failure',
    source: 'forgejo',
    action: 'action_run_failure',
    ...(ci.mainRed ? { label: ci.mainRed } : {}),
    repository: {
      full_name: fullName,
      clone_url: run.repository.clone_url || null,
      html_url: run.repository.html_url || null,
      default_branch: defaultBranch,
    },
    issue: { number: 0, title: '', body: '', html_url: null, comments: 0, labels: [] },
    ci: {
      run_id: run.id ?? null,
      workflow: String(run.workflow_id || ''),
      commit_sha: run.commit_sha,
      status: String(run.status || ''),
      html_url: run.html_url || null,
      branch: ref,
    },
    sender: { login: run.trigger_user?.login || null },
  };
}

// A comment written on an issue (Forgejo's `issue_comment`, action `created`). Only the comments of HUMAN_LOGIN count: one of them may start the
// last run of its issue again (Dispatcher.onComment). Comments on pull requests, edited or deleted comments and those of anybody else are ignored.
// The payload is read for the author (`comment.user.login`, else the sender), the comment id and the issue; the dispatcher reads the issue from the forge.
function normalizeComment(
  payload: Json,
  allowedRepos: Set<string>,
  human?: string,
  reviewEpicComments = false,
): ForgeEvent | null {
  if (payload?.action !== 'created') return null;
  const fullName = allowedName(payload.repository?.full_name, allowedRepos);
  if (fullName === null) return null;
  const issue = payload.issue;
  if (!issue || !decodePositiveForgeNumber(issue.number).ok) return null;
  // A pull request is an issue too: Forgejo marks it with a `pull_request` object (Gitea adds `is_pull`). Those comments are not handled here.
  if (issue.pull_request || payload.is_pull === true) return null;
  const comment = payload.comment;
  const epicReview =
    reviewEpicComments && typeof comment?.body === 'string' && comment.body.trim() === '/forgehands review-epic';
  const commentAuthor =
    typeof comment?.user?.login === 'string' && comment.user.login.length > 0 ? comment.user.login : null;
  const author = epicReview ? commentAuthor : String(comment?.user?.login || payload.sender?.login || '');
  if (!epicReview && (!human || !author || author.toLowerCase() !== human.toLowerCase())) return null;
  if (!/^\d{1,18}$/.test(String(comment?.id ?? ''))) return null;
  const present = labelNames(issue.labels);
  return {
    type: 'issues.commented',
    source: 'forgejo',
    action: 'created',
    repository: {
      full_name: fullName,
      clone_url: payload.repository.clone_url || null,
      html_url: payload.repository.html_url || null,
      default_branch: payload.repository.default_branch || null,
    },
    issue: {
      number: issue.number,
      title: String(issue.title || '').slice(0, 1000),
      body: String(issue.body || '').slice(0, 50000),
      html_url: issue.html_url || null,
      comments: Number.isSafeInteger(issue.comments) && issue.comments > 0 ? issue.comments : 0,
      labels: present,
    },
    comment: epicReview
      ? { id: String(comment.id), login: author, review_epic: true }
      : { id: String(comment.id), login: author },
    sender: { login: author },
  };
}

// A closed issue: the issues that depend on it may be ready now (see the dispatcher).
function normalizeClosed(payload: Json, allowedRepos: Set<string>): ForgeEvent | null {
  const fullName = allowedName(payload.repository?.full_name, allowedRepos);
  const issue = payload.issue;
  if (fullName === null) return null;
  if (!issue || !decodePositiveForgeNumber(issue.number).ok) return null;
  return {
    type: 'issues.closed',
    source: 'forgejo',
    action: 'closed',
    repository: {
      full_name: fullName,
      clone_url: payload.repository.clone_url || null,
      html_url: payload.repository.html_url || null,
      default_branch: payload.repository.default_branch || null,
    },
    issue: {
      number: issue.number,
      title: String(issue.title || '').slice(0, 1000),
      body: '',
      html_url: issue.html_url || null,
      comments: 0,
      labels: [],
    },
    sender: { login: payload.sender?.login || null },
  };
}

// A push to the default branch: the open pull requests may have fallen behind (see the dispatcher). A push to a release branch only lets the
// reverts merged into it be read (see MergedTickets). Other branches and deletions do not count.
function normalizePush(payload: Json, allowedRepos: Set<string>): PushEvent | ReleasePushEvent | null {
  const fullName = allowedName(payload?.repository?.full_name, allowedRepos);
  const branch = payload?.repository?.default_branch;
  if (fullName === null || typeof branch !== 'string' || !branch) return null;
  if (typeof payload.ref === 'string' && payload.ref.startsWith('refs/heads/')) {
    const pushed = payload.ref.slice('refs/heads/'.length);
    if (pushed !== branch && RELEASE_BRANCH.test(pushed)) return normalizeReleasePush(payload, fullName, pushed);
  }
  if (payload.ref !== 'refs/heads/' + branch) return null;
  if (!decodeForgeCommitPrefix(payload.after).ok || /^0+$/.test(payload.after)) return null;
  return {
    type: 'push.default',
    source: 'forgejo',
    repository: {
      full_name: fullName,
      clone_url: payload.repository.clone_url || null,
      html_url: payload.repository.html_url || null,
      default_branch: branch,
    },
    after: payload.after,
    sender: { login: payload.sender?.login || null },
  };
}

// A push to a release branch (release/<major>.<minor>). Only a revert merged into it is read from this push, so it is a separate event that
// does not refresh the open pull requests the way a push to the default branch does.
function normalizeReleasePush(payload: Json, fullName: string, branch: string): ReleasePushEvent | null {
  if (!decodeForgeCommitPrefix(payload.after).ok || /^0+$/.test(payload.after)) return null;
  return {
    type: 'push.release',
    source: 'forgejo',
    repository: {
      full_name: fullName,
      clone_url: payload.repository.clone_url || null,
      html_url: payload.repository.html_url || null,
      default_branch: payload.repository.default_branch || null,
    },
    branch,
    after: payload.after,
    sender: { login: payload.sender?.login || null },
  };
}

// Could a branch of this name carry a pull request ForgeHands reviews: an agent branch, or one a listed bot may use? The dispatcher checks
// the pull request itself (author, state, head) against the forge; this only keeps pushes of every other branch from costing an API call.
function reviewableBranch(branch: unknown, bots?: NormalizeOptions['bots']): branch is string {
  if (typeof branch !== 'string' || !branch) return false;
  if (issueOfBranch(branch) !== null || REVERT_BRANCH.test(branch)) return true;
  return (
    !!bots &&
    bots.authors.size > 0 &&
    (!bots.prefixes.length || bots.prefixes.some((prefix) => branch.startsWith(prefix)))
  );
}

// The actions of a pull request event that put a commit on it: it was opened or reopened, or its branch got a new head.
const HEAD_ACTIONS = new Set(['opened', 'reopened', 'synchronized', 'synchronize']);

// A push to a branch that is not the default one. Whether a pull request of an agent or bot stands on it is for the dispatcher to read.
function normalizeBranchPush(
  payload: Json,
  allowedRepos: Set<string>,
  bots?: NormalizeOptions['bots'],
): BranchPushEvent | null {
  const fullName = allowedName(payload?.repository?.full_name, allowedRepos);
  if (fullName === null || typeof payload.ref !== 'string' || !payload.ref.startsWith('refs/heads/')) return null;
  const branch = payload.ref.slice('refs/heads/'.length);
  if (branch === payload.repository.default_branch || !reviewableBranch(branch, bots)) return null;
  if (!decodeForgeCommitPrefix(payload.after).ok || /^0+$/.test(payload.after)) return null;
  return {
    type: 'push.branch',
    source: 'forgejo',
    repository: {
      full_name: fullName,
      clone_url: payload.repository.clone_url || null,
      html_url: payload.repository.html_url || null,
      default_branch: payload.repository.default_branch || null,
    },
    branch,
    after: payload.after,
    sender: { login: payload.sender?.login || null },
  };
}

// A pull request opened or updated: the same trigger as a push, with the pull request already named. This covers the pull request that is
// opened after the branch was pushed (the push found none) and a forge that reports a new head only as a pull request event.
function normalizeBranchPull(
  payload: Json,
  allowedRepos: Set<string>,
  bots?: NormalizeOptions['bots'],
): BranchPushEvent | null {
  const pr = payload?.pull_request;
  const fullName = allowedName(payload?.repository?.full_name, allowedRepos);
  if (!pr || typeof pr !== 'object' || fullName === null) return null;
  if (
    !decodePositiveForgeNumber(pr.number).ok ||
    pr.state !== 'open' ||
    pr.merged ||
    !reviewableBranch(pullBranch(pr), bots)
  )
    return null;
  if (!decodeForgeCommitPrefix(pr.head?.sha).ok) return null;
  return {
    type: 'push.branch',
    source: 'forgejo',
    repository: {
      full_name: fullName,
      clone_url: payload.repository.clone_url || null,
      html_url: payload.repository.html_url || null,
      default_branch: payload.repository.default_branch || null,
    },
    branch: pullBranch(pr),
    after: pr.head.sha,
    pull_request: pr.number,
    sender: { login: payload.sender?.login || null },
  };
}

function normalizeBodyEdit(payload: Json, allowedRepos: Set<string>): BodyEditEvent | null {
  const changes = payload?.changes;
  if (payload?.action !== 'edited' || !changes || typeof changes !== 'object' || !Object.hasOwn(changes, 'body'))
    return null;
  const pr = payload.pull_request;
  const fullName = allowedName(payload.repository?.full_name, allowedRepos);
  if (!pr || typeof pr !== 'object' || fullName === null) return null;
  if (!decodePositiveForgeNumber(pr.number).ok || pr.state !== 'open' || pr.merged) return null;
  const branch = pullBranch(pr);
  if (issueOfBranch(branch) === null || !decodeForgeCommitPrefix(pr.head?.sha).ok) return null;
  const headRepo = pr.head.repo?.full_name;
  if (headRepo != null && headRepo !== fullName) return null;
  return {
    type: 'pull_request.body_edited',
    source: 'forgejo',
    repository: {
      full_name: fullName,
      clone_url: payload.repository.clone_url || null,
      html_url: payload.repository.html_url || null,
      default_branch: payload.repository.default_branch || null,
    },
    branch,
    after: pr.head.sha,
    pull_request: pr.number,
    sender: { login: payload.sender?.login || null },
  };
}
