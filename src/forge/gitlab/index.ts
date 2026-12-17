import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { DryLog, isDry, isWrite } from '../../dry.ts';
import { metrics } from '../../metrics.ts';
import type {
  AgentApi,
  ChangedFile,
  Comment,
  CommitStatus,
  Compare,
  Forge,
  Issue,
  Label,
  LabelEvent,
  ListPullsOptions,
  MergeOptions,
  PullRequest,
  Review,
  ReviewVerdict,
  Subject,
  Transport,
  UpdateBranchResult,
} from '../../types/forge.ts';
import type { Config, Fetch, ForgeAccess, Json } from '../../types.ts';
import {
  decodeBase64,
  decodeKnowledgeText,
  isKnowledgeRequest,
  knowledgeResponseCap,
  readCappedBody,
} from '../knowledge.ts';
import { type LabelEntry, readLabelEventPages, timeOf } from '../label-events.ts';
import { decodeGitlabApiLabelSnapshot } from '../payload-format.ts';
import { readGitlabReleaseRange } from './release-range.ts';
import { normalizeGitlabEvent } from './webhook.ts';

export interface GitlabConfig {
  forgeAccess?: ForgeAccess | null;
  timeoutMs: number;
  dryRun: Config['dryRun'];
  dryRunRepos: Config['dryRunRepos'];
}

// One call to the GitLab API (v4) for a project, addressed by its URL-encoded path ("group%2Fsub%2Fproject"), as the user whose personal,
// project or group access token ForgeHands holds (header PRIVATE-TOKEN). Like the Forgejo transport this is where a dry run stops writes
// and where API errors are counted (under the same `forgejo` metric name, which counts "the forge").
export async function gitlabCall(
  config: GitlabConfig,
  send: Fetch,
  repository: string,
  method: string,
  path: string,
  body?: unknown,
  dry: DryLog = new DryLog(),
  maxBytes?: number,
): Promise<Json> {
  if (isWrite(method) && isDry(config, repository)) {
    dry.record(repository, method, path, body);
    return { id: 0, dry_run: true };
  }
  const { url, token } = config.forgeAccess as ForgeAccess;
  const response = await send(
    url + '/api/v4' + (repository ? '/projects/' + encodeURIComponent(repository) : '') + path,
    {
      method,
      headers: { 'private-token': token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(config.timeoutMs),
      redirect: 'error',
    },
  ).catch((error) => {
    metrics.apiError('forgejo', null);
    throw error;
  });
  if (!response.ok) {
    metrics.apiError('forgejo', response.status);
    throw new Error(method + ' ' + path + ' -> HTTP ' + response.status);
  }
  if (maxBytes === undefined) return response.json().catch(() => null);
  const bytes = await readCappedBody(response, maxBytes);
  if (bytes === null) throw new Error(method + ' ' + path + ' -> response too large');
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

export function gitlabTransport(config: GitlabConfig, send: Fetch, dry: DryLog = new DryLog()): Transport {
  return (repository, method, path, body, maxBytes) =>
    gitlabCall(config, send, repository, method, path, body, dry, maxBytes);
}

// GitLab marks a draft merge request by a title prefix (the `draft` field of the API follows it). `WIP:` is not recognised any more.
export const GITLAB_DRAFT = /^\s*(?:\[Draft\]|\(Draft\)|Draft:)\s*/i;

// The paths an agent calls itself. The base is the agent's FORGEJO_URL secret (the neutral FORGE_URL reaches it under that name).
export function gitlabAgentApi(repository: string): AgentApi {
  const api = '$FORGEJO_URL/api/v4/projects/' + encodeURIComponent(repository);
  return {
    name: 'GitLab',
    workflows: '.gitlab-ci.yml (and the files it includes)',
    secrets:
      'the FORGEJO_TOKEN and FORGEJO_URL secrets (FORGEJO_URL is the GitLab instance, the token goes in the PRIVATE-TOKEN header; the "pull requests" below are merge requests, their numbers are the iid)',
    issue: (number) => api + '/issues/' + number,
    issueComments: (number) => api + '/issues/' + number + '/notes',
    pullComments: (number) => api + '/merge_requests/' + number + '/notes',
    pull: (number) => api + '/merge_requests/' + number,
    pullDiff: (number) => api + '/merge_requests/' + number + '/diffs',
    // GitLab has no list of reviews: what a reviewer leaves are discussions (inline ones are the review comments), approvals are a state.
    pullReviews: (number) => api + '/merge_requests/' + number + '/discussions',
    // GitLab's REST API has no review object: the verdict is a note that begins with the verdict line and names the commit, and an
    // approval (pinned to the commit) when it says yes. ForgeHands reads both (see `listReviews`).
    reviewPost: (number, sha) =>
      'two steps. First POST ' +
      api +
      '/merge_requests/' +
      number +
      '/notes with a JSON body {"body": "<the review>"}; the review text ends with the line `Commit: ' +
      sha +
      '`. Then, only when you approve, POST ' +
      api +
      '/merge_requests/' +
      number +
      '/approve with {"sha": "' +
      sha +
      '"}. "REQUEST_CHANGES" below means the note alone, with `## Verdict: NOT OK`, and no approve call',
    pulls: () => api + '/merge_requests?state=all&per_page=100',
    labels: () => api + '/labels',
    issueLabels: (number) => api + '/issues/' + number,
    pullLabels: (number) => api + '/merge_requests/' + number,
    issueLabel: (number, id) => api + '/issues/' + number + '?remove_labels=' + id,
    pullLabel: (number, id) => api + '/merge_requests/' + number + '?remove_labels=' + id,
    // Labels are named, not numbered: the "id" of a label is its name.
    addLabelsBody: '{"add_labels":"<id>"}',
    addLabelsMethod: 'PUT',
    removeLabelMethod: 'PUT',
    issues: () => api + '/issues',
    issueCreateBody: '{"title":"<title>","description":"<body>","labels":"<label name>"}',
    closeBody: '{"state_event":"close"}',
    closeMethod: 'PUT',
  };
}

// A signed delivery older than this (or this far in the future) is refused: the signature alone does not stop a replay.
const SIGNED_MAX_AGE_MS = 5 * 60000;

// GitLab's signing token: whsec_ and the base64 of the key.
export function isSigningToken(secret: string): boolean {
  return secret.startsWith('whsec_');
}

// Standard Webhooks: HMAC-SHA256 with the decoded key over "<webhook-id>.<webhook-timestamp>.<body>", base64, sent as "v1,<signature>"
// (several may be sent, separated by spaces; one that matches is enough). The timestamp is in seconds.
function verifySigned(
  secret: string,
  raw: Buffer,
  headers: Parameters<Forge['verifyWebhook']>[2],
  now: number,
): boolean {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signatures = headers['webhook-signature'];
  if (
    typeof id !== 'string' ||
    typeof timestamp !== 'string' ||
    typeof signatures !== 'string' ||
    !/^\d{1,12}$/.test(timestamp)
  )
    return false;
  if (Math.abs(now - Number(timestamp) * 1000) > SIGNED_MAX_AGE_MS) return false;
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const expected = createHmac('sha256', key)
    .update(id + '.' + timestamp + '.')
    .update(raw)
    .digest('base64');
  return signatures.split(' ').some((entry) => entry.startsWith('v1,') && sameSecret(entry.slice(3), expected));
}

// Constant time and independent of the length: both sides are hashed first, so timingSafeEqual always compares 32 bytes.
function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

const NOT_FINISHED = new Set([
  'created',
  'waiting_for_resource',
  'preparing',
  'waiting_for_callback',
  'pending',
  'running',
  'scheduled',
  'manual',
]);
const IGNORED = new Set(['canceled', 'canceling', 'skipped']);

// One resource label event; every entry is a label change, so a malformed one makes the history unreadable.
function gitlabLabelEntry(entry: unknown): LabelEntry {
  if (entry === null || typeof entry !== 'object') return null;
  const item = entry as Json;
  const label = item.label as Json | null | undefined;
  const user = item.user as Json | null | undefined;
  const at = timeOf(item.created_at);
  if (typeof item.id !== 'number' || !Number.isSafeInteger(item.id) || typeof label?.name !== 'string' || at === null)
    return null;
  if (item.action !== 'add' && item.action !== 'remove') return null;
  if (user !== null && user !== undefined && typeof user.username !== 'string') return null;
  return {
    id: item.id,
    action: item.action,
    label: label.name,
    actor: typeof user?.username === 'string' ? user.username.toLowerCase() : null,
    at,
  };
}

function labelsOfJson(labels: unknown): Label[] {
  const snapshot = decodeGitlabApiLabelSnapshot(labels);
  return snapshot.ok ? snapshot.value.names.map((name) => ({ id: name, name })) : [];
}

// A merge request in the shape the core reads. `iid` is the number; `opened` is open, `merged` is closed and merged.
export function toPull(mr: Json, repository: string): PullRequest {
  const fork = mr.source_project_id && mr.target_project_id && mr.source_project_id !== mr.target_project_id;
  return {
    number: mr.iid,
    title: String(mr.title ?? ''),
    body: String(mr.description ?? ''),
    state: mr.state === 'opened' || mr.state === 'locked' ? 'open' : 'closed',
    merged: mr.state === 'merged',
    // `has_conflicts` is true only when GitLab computed a conflict; an unchecked merge request says nothing.
    mergeable: mr.has_conflicts === true || mr.detailed_merge_status === 'conflict' ? false : undefined,
    merge_base: mr.diff_refs?.base_sha || undefined,
    merged_at: mr.merged_at ?? null,
    updated_at: mr.updated_at,
    html_url: mr.web_url ?? null,
    user: { login: mr.author?.username, username: mr.author?.username },
    // The head of a fork is somebody else's code: it never carries the name of this project.
    head: {
      ref: mr.source_branch,
      sha: mr.sha || mr.diff_refs?.head_sha || '',
      repo: { full_name: fork ? 'fork:' + mr.source_project_id : repository },
    },
    base: { ref: mr.target_branch },
    labels: labelsOfJson(mr.labels),
  };
}

export function toIssue(issue: Json): Issue {
  return {
    number: issue.iid,
    title: String(issue.title ?? ''),
    body: String(issue.description ?? ''),
    state: issue.state === 'closed' ? 'closed' : 'open',
    html_url: issue.web_url ?? null,
    created_at: issue.created_at,
    comments: issue.user_notes_count ?? 0,
    labels: labelsOfJson(issue.labels),
  };
}

export interface GitlabOptions {
  /** Waits between two looks at a rebase in progress (a test passes a fake). */
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  maxPolls?: number;
  /** The clock the age of a signed delivery is measured with (a test passes a fake). */
  now?: () => number;
}

const fileOf = (diff: Json): ChangedFile => ({
  filename: diff.new_path,
  ...(diff.renamed_file && diff.old_path !== diff.new_path ? { previous_filename: diff.old_path } : {}),
});
const commentOf = (note: Json): Comment => ({
  id: note.id,
  created_at: note.created_at,
  body: note.body,
  user: { login: note.author?.username },
});

// GitLab's API (v4) and its webhooks. Merge requests are the pull requests, with their iid as the number. Issues and merge requests
// are numbered apart, which is why comment and label calls take a `Subject`.
export class GitlabForge implements Forge {
  readonly kind = 'gitlab' as const;
  readonly webhookPath = '/webhooks/gitlab';
  call: Transport;
  sleep: (ms: number) => Promise<void>;
  pollMs: number;
  maxPolls: number;
  now: () => number;
  projectIds = new Map<string, number>();
  login: string | null = null;

  constructor(
    call: Transport,
    {
      sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      pollMs = 1000,
      maxPolls = 30,
      now = Date.now,
    }: GitlabOptions = {},
  ) {
    this.call = call;
    this.now = now;
    this.sleep = sleep;
    this.pollMs = pollMs;
    this.maxPolls = maxPolls;
  }

  agent(repository: string): AgentApi {
    return gitlabAgentApi(repository);
  }
  // The user of the token, read once from /user (not project-scoped). A failed read is not remembered, so the next check asks again.
  async agentLogin(): Promise<string | null> {
    if (this.login) return this.login;
    const user = await this.call('', 'GET', '/user');
    this.login = typeof user?.username === 'string' ? user.username.trim().toLowerCase() || null : null;
    return this.login;
  }

  // A secret of the form whsec_<base64> is GitLab's signing token (GitLab 19.0 on, Standard Webhooks): the delivery must carry a valid
  // HMAC of its id, timestamp and body, and be at most SIGNED_MAX_AGE_MS old. The plain token is then not accepted at all, so a delivery
  // cannot fall back to the weaker check. Any other secret is the secret token: `X-Gitlab-Token` is the secret itself, sent in clear,
  // not bound to the body, so anybody who sees one delivery (a proxy log, a TLS-terminating hop) can replay it with another body.
  verifyWebhook(secret: string, raw: Buffer, headers: Parameters<Forge['verifyWebhook']>[2]): boolean {
    if (isSigningToken(secret)) return verifySigned(secret, raw, headers, this.now());
    const token = headers['x-gitlab-token'];
    return typeof token === 'string' && token.length > 0 && sameSecret(token, secret);
  }
  eventName(headers: Parameters<Forge['eventName']>[0]): unknown {
    return headers['x-gitlab-event'];
  }
  // `Idempotency-Key` stays the same across the retries of one delivery (`webhook-id` carries the same value).
  deliveryId(headers: Parameters<Forge['deliveryId']>[0], raw: Buffer, event: unknown): string {
    const candidate = headers['idempotency-key'] || headers['webhook-id'];
    if (typeof candidate === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(candidate)) return candidate;
    return createHash('sha256')
      .update(event + ':')
      .update(raw)
      .digest('hex');
  }
  normalizeEvent(...args: Parameters<Forge['normalizeEvent']>): ReturnType<Forge['normalizeEvent']> {
    return normalizeGitlabEvent(...args);
  }

  async getPull(repository: string, number: number): Promise<PullRequest> {
    return toPull(await this.call(repository, 'GET', '/merge_requests/' + number), repository);
  }
  async listPulls(repository: string, { state, limit, sort, page }: ListPullsOptions): Promise<PullRequest[]> {
    const order =
      '&order_by=updated_at&sort=desc&per_page=' + Math.min(limit, 100) + (page === undefined ? '' : '&page=' + page);
    // Forgejo's "closed" includes merged ones, GitLab keeps them apart.
    const states = state === 'open' ? ['opened'] : state === 'closed' ? ['closed', 'merged'] : ['all'];
    const lists = await Promise.all(
      states.map((one) => this.call(repository, 'GET', '/merge_requests?state=' + one + order)),
    );
    const all = lists.flatMap((list) => (Array.isArray(list) ? list : []) as Json[]);
    if (states.length > 1 || sort) all.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
    return all.slice(0, limit).map((mr) => toPull(mr, repository));
  }
  async pullFiles(repository: string, number: number, limit: number, page?: number): Promise<ChangedFile[]> {
    const diffs = await this.call(
      repository,
      'GET',
      '/merge_requests/' +
        number +
        '/diffs?per_page=' +
        Math.min(limit, 100) +
        (page === undefined ? '' : '&page=' + page),
    );
    return (Array.isArray(diffs) ? diffs : []).map(fileOf);
  }
  async compare(repository: string, base: string, head: string): Promise<Compare> {
    const result = await this.call(
      repository,
      'GET',
      '/repository/compare?from=' + encodeURIComponent(base) + '&to=' + encodeURIComponent(head),
    );
    return {
      total_commits: Array.isArray(result?.commits) ? result.commits.length : undefined,
      files: (Array.isArray(result?.diffs) ? result.diffs : []).map(fileOf),
    };
  }
  // The rebase is asynchronous: PUT .../rebase answers 202 and the work happens in the background. The merge request tells when it is
  // done (`rebase_in_progress`), and `merge_error` is set when the rebase failed, which is what a conflict looks like.
  async updateBranch(repository: string, number: number): Promise<UpdateBranchResult> {
    const started = await this.call(repository, 'PUT', '/merge_requests/' + number + '/rebase');
    if (started?.dry_run) return 'updated';
    for (let poll = 0; poll < this.maxPolls; poll++) {
      await this.sleep(this.pollMs);
      const mr = await this.call(repository, 'GET', '/merge_requests/' + number + '?include_rebase_in_progress=true');
      if (mr?.rebase_in_progress) continue;
      return mr?.merge_error ? 'conflict' : 'updated';
    }
    throw new Error('rebase of !' + number + ' still in progress after ' + this.maxPolls + ' looks');
  }
  // The merge method of GitLab (merge commit, semi-linear, fast-forward) is a setting of the project, not a parameter of the call; only
  // `squash` can be asked for. The `sha` makes GitLab refuse (409) when the branch moved since the checks.
  // A 404 means the branch is gone already, which is the state the caller wants; any other failure throws.
  async removeBranch(repository: string, branch: string): Promise<'deleted' | 'gone'> {
    try {
      await this.call(repository, 'DELETE', '/repository/branches/' + encodeURIComponent(branch));
      return 'deleted';
    } catch (error) {
      if (/HTTP 404\b/.test(error.message)) return 'gone';
      throw error;
    }
  }
  async mergePull(repository: string, number: number, { method, headSha, deleteBranch }: MergeOptions): Promise<void> {
    await this.call(repository, 'PUT', '/merge_requests/' + number + '/merge', {
      sha: headSha,
      squash: method === 'squash',
      should_remove_source_branch: deleteBranch,
    });
  }
  isWip(title: string): boolean {
    return GITLAB_DRAFT.test(title);
  }
  stripWip(title: string): string {
    return title.replace(GITLAB_DRAFT, '');
  }
  async closePull(repository: string, number: number): Promise<void> {
    await this.call(repository, 'PUT', '/merge_requests/' + number, { state_event: 'close' });
  }
  async setPullTitle(repository: string, number: number, title: string): Promise<void> {
    await this.call(repository, 'PUT', '/merge_requests/' + number, { title });
  }

  // What GitLab has instead of reviews. A review of ForgeHands is a note that begins with `## Verdict: OK` or `## Verdict: NOT OK` and
  // ends with `Commit: <sha>` (what `submitReview` and the agent prompt write), plus, for OK, an approval by the same user (listed
  // by the approvals API). The note gives the review its text and its commit, because an approval alone names neither and might survive
  // a push. An OK without that user's approval is no review at all; NOT OK is a request for changes. The newest such note per user wins.
  async listReviews(repository: string, number: number): Promise<Review[]> {
    const [approvals, notes] = await Promise.all([
      this.call(repository, 'GET', '/merge_requests/' + number + '/approvals'),
      this.call(repository, 'GET', '/merge_requests/' + number + '/notes?sort=asc&order_by=created_at&per_page=100'),
    ]);
    const approvers = new Set(
      (Array.isArray(approvals?.approved_by) ? approvals.approved_by : []).map((entry: Json) =>
        String(entry.user?.username || '').toLowerCase(),
      ),
    );
    const reviews: Review[] = [];
    for (const note of (Array.isArray(notes) ? notes : []) as Json[]) {
      const login = String(note.author?.username || '');
      const verdict = /^\s*#+\s*Verdict\s*:\s*(not\s+ok|ok)\b/i.exec(String(note.body || ''));
      const commit = /\bCommit\s*:\s*`?([0-9a-f]{40,64})\b/i.exec(String(note.body || ''));
      if (note.system || !login || !verdict || !commit) continue;
      const ok = !/^not/i.test(verdict[1]);
      if (ok && !approvers.has(login.toLowerCase())) continue;
      reviews.push({
        id: note.id,
        state: ok ? 'APPROVED' : 'REQUEST_CHANGES',
        body: String(note.body),
        commit_id: commit[1],
        user: { login },
        submitted_at: note.created_at,
      });
    }
    return reviews;
  }
  // The inline comments (diff notes) of one reviewer. `reviewId` is the id of a review from `listReviews`; GitLab does not group inline
  // notes by review, so these are all the inline notes of the author of that review note.
  async listReviewComments(repository: string, number: number, reviewId: Review['id']): Promise<Comment[]> {
    const notes = await this.call(
      repository,
      'GET',
      '/merge_requests/' + number + '/notes?sort=asc&order_by=created_at&per_page=100',
    );
    const author = (Array.isArray(notes) ? notes : []).find((note: Json) => note.id === reviewId)?.author?.id;
    return (Array.isArray(notes) ? notes : [])
      .filter(
        (note: Json) => note.type === 'DiffNote' && !note.system && author !== undefined && note.author?.id === author,
      )
      .map(commentOf);
  }
  // Submit a review the way `listReviews` reads it: the note (with the commit named on its last line) and, for approve, the approval
  // pinned to the commit. GitLab's REST API has no "request changes": that verdict is the note alone, which should begin with
  // `## Verdict: NOT OK`. The note comes first, so that the approval event finds it.
  async submitReview(
    repository: string,
    number: number,
    verdict: ReviewVerdict,
    body: string,
    commitSha?: string,
  ): Promise<void> {
    const text = commitSha && !body.includes(commitSha) ? body + '\n\nCommit: ' + commitSha : body;
    if (text) await this.call(repository, 'POST', '/merge_requests/' + number + '/notes', { body: text });
    if (verdict === 'approve')
      await this.call(
        repository,
        'POST',
        '/merge_requests/' + number + '/approve',
        commitSha ? { sha: commitSha } : {},
      );
  }

  // The pipelines of a commit, folded into one answer. Of the pipelines that ran for the same ref and source (a rerun on the same commit)
  // only the newest counts. Cancelled and skipped ones say nothing; a pipeline waiting for a manual job is not finished.
  async commitStatus(repository: string, sha: string): Promise<CommitStatus> {
    const list = await this.call(
      repository,
      'GET',
      '/pipelines?sha=' + encodeURIComponent(sha) + '&order_by=id&sort=desc&per_page=100',
    );
    const newest = new Map<string, string>();
    for (const pipeline of (Array.isArray(list) ? list : []) as Json[]) {
      const key = pipeline.source + ' ' + pipeline.ref;
      if (!newest.has(key) && !IGNORED.has(pipeline.status)) newest.set(key, String(pipeline.status));
    }
    const states = [...newest.values()];
    const state = states.includes('failed')
      ? 'failure'
      : states.some((status) => NOT_FINISHED.has(status)) || !states.length
        ? 'pending'
        : 'success';
    return { state, total_count: states.length };
  }
  async commitTime(repository: string, sha: string): Promise<string | null> {
    const commit = await this.call(repository, 'GET', '/repository/commits/' + encodeURIComponent(sha));
    return commit?.created_at || commit?.committed_date || null;
  }
  async branchTip(repository: string, branch: string): Promise<string | null> {
    const head = await this.call(repository, 'GET', '/repository/branches/' + encodeURIComponent(branch));
    return head?.commit?.id || null;
  }

  // Pages of 50 until an empty one: a server may cap the page size below the limit asked for, so a short page does not end the list.
  async listTags(repository: string): Promise<string[]> {
    const names = new Set<string>();
    for (let page = 1; page <= 20; page++) {
      const list: Json = await this.call(repository, 'GET', '/repository/tags?per_page=50&page=' + page);
      if (!Array.isArray(list) || list.length > 50) throw new Error('invalid_gitlab_tag_page');
      if (list.length === 0) return [...names];
      for (const entry of list) {
        const name = entry?.name;
        if (typeof name !== 'string' || name.trim() !== name || !name || names.has(name))
          throw new Error('invalid_gitlab_tag_page');
        names.add(name);
      }
    }
    throw new Error('incomplete_gitlab_tag_history');
  }
  readVerifiedReleaseRange(repository: string, baselineTag: string) {
    return readGitlabReleaseRange(this.call, repository, baselineTag);
  }
  async getReleaseIssue(repository: string, number: number): Promise<Issue> {
    const issue = await this.call(repository, 'GET', '/issues/' + number);
    if (
      issue?.iid !== number ||
      (issue.state !== 'opened' && issue.state !== 'closed') ||
      (issue.issue_type != null && issue.issue_type !== 'issue') ||
      issue.pull_request != null ||
      typeof issue.title !== 'string' ||
      (issue.description != null && typeof issue.description !== 'string') ||
      !Array.isArray(issue.labels) ||
      !issue.labels.every((label: unknown) => typeof label === 'string' && label.length > 0) ||
      new Set(issue.labels).size !== issue.labels.length
    )
      throw new Error('invalid_gitlab_release_issue');
    return toIssue(issue);
  }
  async releaseDependencies(repository: string, number: number): Promise<readonly { state: 'open' | 'closed' }[]> {
    const states: { state: 'open' | 'closed' }[] = [];
    const seen = new Set<string>();
    for (let page = 1; page <= 10; page++) {
      const links: Json = await this.call(repository, 'GET', '/issues/' + number + '/links?per_page=50&page=' + page);
      if (!Array.isArray(links) || links.length > 50) throw new Error('invalid_gitlab_release_links');
      if (links.length === 0) return states;
      for (const link of links) {
        if (
          !Number.isSafeInteger(link?.project_id) ||
          link.project_id <= 0 ||
          !Number.isSafeInteger(link.iid) ||
          link.iid <= 0 ||
          !['relates_to', 'blocks', 'is_blocked_by'].includes(link.link_type) ||
          (link.state !== 'opened' && link.state !== 'closed')
        )
          throw new Error('invalid_gitlab_release_links');
        const key = link.project_id + ':' + link.iid + ':' + link.link_type;
        if (seen.has(key)) throw new Error('incomplete_gitlab_release_links');
        seen.add(key);
        if (link.link_type === 'is_blocked_by') states.push({ state: link.state === 'closed' ? 'closed' : 'open' });
      }
    }
    throw new Error('incomplete_gitlab_release_links');
  }
  async getIssue(repository: string, number: number): Promise<Issue> {
    return toIssue(await this.call(repository, 'GET', '/issues/' + number));
  }
  async listIssues(
    repository: string,
    { state, limit, page }: Parameters<NonNullable<Forge['listIssues']>>[1],
  ): Promise<Issue[]> {
    const filter = state === 'all' ? '' : '&state=' + (state === 'open' ? 'opened' : 'closed');
    const path = '/issues?scope=all&per_page=' + Math.min(limit, 100) + '&page=' + page + filter;
    const issues = await this.call(repository, 'GET', path);
    if (!Array.isArray(issues)) throw new Error('GET ' + path + ' did not answer with a list');
    return issues.map(toIssue);
  }
  async updateIssueBody(repository: string, number: number, body: string): Promise<void> {
    await this.call(repository, 'PUT', '/issues/' + number, { description: body });
  }
  async closeIssue(repository: string, number: number): Promise<void> {
    await this.call(repository, 'PUT', '/issues/' + number, { state_event: 'close' });
  }
  async reopenIssue(repository: string, number: number): Promise<void> {
    await this.call(repository, 'PUT', '/issues/' + number, { state_event: 'reopen' });
  }
  dependencies(repository: string, number: number): Promise<Issue[]> {
    return this.links(repository, number, 'is_blocked_by');
  }
  blocks(repository: string, number: number): Promise<Issue[]> {
    return this.links(repository, number, 'blocks');
  }
  // GitLab Free has no dependencies; without Premium the link is refused, so log it instead of throwing.
  async addDependency(repository: string, number: number, dependsOn: number): Promise<void> {
    try {
      await this.call(repository, 'POST', '/issues/' + number + '/links', {
        target_project_id: encodeURIComponent(repository),
        target_issue_iid: dependsOn,
        link_type: 'is_blocked_by',
      });
    } catch (error) {
      if (/HTTP (402|403|404)\b/.test(error.message)) {
        console.error(
          'gitlab: cannot link issue ' +
            number +
            ' of ' +
            repository +
            ' to ' +
            dependsOn +
            ' (needs GitLab Premium): ' +
            error.message,
        );
        return;
      }
      throw error;
    }
  }
  // Issue links of the type `blocks` / `is_blocked_by` need GitLab Premium. Without it (or without the right to see them) GitLab answers
  // 403 or 404, or lists no such link: then there are no dependencies and nothing is held back. Links into other projects are left out,
  // because a number here means an issue of this project. A link into another project is dropped, never relabelled as local, because GitLab's link payload gives a project id and an IID only and the project path is not guessed.
  async links(repository: string, number: number, type: 'blocks' | 'is_blocked_by'): Promise<Issue[]> {
    let links: Json;
    try {
      links = await this.call(repository, 'GET', '/issues/' + number + '/links');
    } catch (error) {
      if (/HTTP (402|403|404)\b/.test(error.message)) return [];
      throw error;
    }
    const own = (Array.isArray(links) ? links : []).filter((link: Json) => link.link_type === type);
    if (!own.length) return [];
    const project = await this.projectId(repository);
    if (!Number.isSafeInteger(project) || project <= 0) return [];
    return own
      .filter((link: Json) => link.project_id === project)
      .map((link: Json) => ({ ...toIssue(link), dependencyRepository: repository.trim().toLowerCase() }));
  }
  async projectId(repository: string): Promise<number> {
    const known = this.projectIds.get(repository);
    if (known !== undefined) return known;
    const project = await this.call(repository, 'GET', '');
    this.projectIds.set(repository, project?.id);
    return project?.id;
  }

  // The notes of an issue or merge request, oldest first, without the system notes ("added label ...", "changed the description").
  async listComments(repository: string, number: number, limit: number, on: Subject = 'pull'): Promise<Comment[]> {
    const notes = await this.call(
      repository,
      'GET',
      this.base(number, on) + '/notes?sort=asc&order_by=created_at&per_page=' + Math.min(limit, 100),
    );
    return (Array.isArray(notes) ? notes : []).filter((note: Json) => !note.system).map(commentOf);
  }
  async listIssueCommentPage(
    repository: string,
    number: number,
    limit: number,
    page: number,
  ): Promise<{ comments: Comment[]; hasMore: boolean }> {
    if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(page) || page <= 0)
      throw new Error('listIssueCommentPage: limit and page must be positive safe integers');
    const size = Math.min(limit, 50);
    const path = '/issues/' + number + '/notes?sort=asc&order_by=created_at&per_page=' + size + '&page=' + page;
    const notes = await this.call(repository, 'GET', path);
    if (!Array.isArray(notes)) throw new Error('GET ' + path + ' did not answer with a list');
    // Count the raw page before filtering: even a page of only system notes may have later comments.
    return { comments: notes.filter((note: Json) => !note.system).map(commentOf), hasMore: notes.length >= size };
  }
  async listDiscussionPage(
    repository: string,
    number: number,
    on: Subject,
    limit: number,
    page: number,
  ): Promise<{ comments: Comment[]; hasMore: boolean }> {
    if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(page) || page <= 0)
      throw new Error('listDiscussionPage: limit and page must be positive safe integers');
    const size = Math.min(limit, 50);
    const path = this.base(number, on) + '/notes?sort=asc&order_by=created_at&per_page=' + size + '&page=' + page;
    const notes = await this.call(repository, 'GET', path);
    if (!Array.isArray(notes)) throw new Error('GET ' + path + ' did not answer with a list');
    // Count the raw page before filtering: even a page of only system notes may have later comments.
    return { comments: notes.filter((note: Json) => !note.system).map(commentOf), hasMore: notes.length >= size };
  }
  async addComment(repository: string, number: number, body: string, on: Subject = 'pull'): Promise<void> {
    await this.call(repository, 'POST', this.base(number, on) + '/notes', { body });
  }
  // Labels are found by name. A name with `::` is a scoped label, which replaces its siblings; `ai:ready` has a single colon and is an
  // ordinary label.
  async findOrCreateLabel(repository: string, name: string, color: string): Promise<Label> {
    const known = await this.call(repository, 'GET', '/labels?per_page=100&search=' + encodeURIComponent(name));
    const found = (Array.isArray(known) ? known : []).find((entry: Json) => entry.name === name);
    if (!found)
      await this.call(repository, 'POST', '/labels', { name, color: color.startsWith('#') ? color : '#' + color });
    return { id: name, name };
  }
  // GitLab pages labels with per_page; the page is capped in bytes like the Forgejo one.
  labelInventoryPage(repository: string, page: number, limit: number): Promise<Json> {
    return this.call(repository, 'GET', '/labels?per_page=' + limit + '&page=' + page, undefined, 256000);
  }
  async labelsOf(repository: string, number: number, on: Subject = 'pull'): Promise<Label[]> {
    return labelsOfJson((await this.call(repository, 'GET', this.base(number, on)))?.labels);
  }
  async addLabels(repository: string, number: number, labels: Label[], on: Subject = 'pull'): Promise<void> {
    await this.call(repository, 'PUT', this.base(number, on), {
      add_labels: labels.map((label) => label.name).join(','),
    });
  }
  async removeLabel(repository: string, number: number, label: Label, on: Subject = 'pull'): Promise<void> {
    await this.call(repository, 'PUT', this.base(number, on), { remove_labels: label.name });
  }
  // GitLab keeps every label change as a resource label event (`add` or `remove`, with the user and the time), for issues and merge requests alike.
  labelEvents(repository: string, number: number, on: Subject): Promise<LabelEvent[] | null> {
    return readLabelEventPages(
      (page) =>
        this.call(repository, 'GET', this.base(number, on) + '/resource_label_events?per_page=100&page=' + page),
      100,
      gitlabLabelEntry,
    );
  }

  // Read-only and pinned to a commit. The files API does not say whether a blob is a symlink, so the tree metadata is checked first:
  // only a regular file (mode 100644 or 100755) is read, and the file's blob id must match that tree entry.
  async readKnowledgeFile(repository: string, path: string, commit: string, maxBytes: number): Promise<string | null> {
    if (!isKnowledgeRequest(path, commit, maxBytes)) return null;
    try {
      const separator = path.lastIndexOf('/');
      const directory = separator === -1 ? '' : path.slice(0, separator);
      let entry: Json = null;
      for (let page = 1; page <= 20; page++) {
        const tree: Json = await this.call(
          repository,
          'GET',
          '/repository/tree?ref=' +
            encodeURIComponent(commit) +
            '&path=' +
            encodeURIComponent(directory) +
            '&per_page=100&page=' +
            page,
          undefined,
          1048576,
        );
        if (!Array.isArray(tree)) return null;
        entry = tree.find((candidate: Json) => candidate?.path === path) ?? null;
        if (entry || tree.length < 100) break;
      }
      if (!entry) return null;
      if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) return null;
      const file: Json = await this.call(
        repository,
        'GET',
        '/repository/files/' + encodeURIComponent(path) + '?ref=' + encodeURIComponent(commit),
        undefined,
        knowledgeResponseCap(maxBytes),
      );
      if (!file || typeof file !== 'object' || Array.isArray(file)) return null;
      if (file.encoding !== 'base64' || typeof file.content !== 'string' || file.blob_id !== entry.id) return null;
      if (typeof file.size === 'number' && file.size > maxBytes) return null;
      const bytes = decodeBase64(file.content);
      return bytes === null ? null : decodeKnowledgeText(bytes, maxBytes);
    } catch {
      return null;
    }
  }

  base(number: number, on: Subject): string {
    return (on === 'issue' ? '/issues/' : '/merge_requests/') + number;
  }
}
