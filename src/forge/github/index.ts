import type { IncomingHttpHeaders } from 'node:http';
// The GitHub client (docs/adr/github-forge.md). Every member the core can use on GitHub is here; the ones GitHub cannot answer faithfully
// are left out, so the core refuses those paths instead of guessing.
import type {
  AgentApi,
  ChangedFile,
  Comment,
  Compare,
  CommitStatus,
  FileAt,
  FileDelete,
  FileWrite,
  Forge,
  Issue,
  Label,
  LabelEvent,
  ListPullsOptions,
  MergeOptions,
  PagedRead,
  PullRequest,
  Review,
  ReviewVerdict,
  Subject,
  Transport,
  UpdateBranchResult,
} from '../../types/forge.ts';
import { DryLog, isDry, isWrite } from '../../dry.ts';
import type { Config, Fetch, Json, NormalizedEvent } from '../../types.ts';
import type { NormalizeOptions } from '../../webhook/events.ts';
import { type LabelEntry, readLabelEventPages, timeOf } from '../label-events.ts';
import { decodeBase64, decodeKnowledgeText, isKnowledgeRequest } from '../knowledge.ts';
import { githubDeliveryId, normalizeGitHubEvent, verifyGitHubSignature } from './webhook.ts';
import {
  type GhCheckRun,
  type GhComment,
  type GhIssue,
  type GhLabel,
  type GhLegacyStatus,
  type GhPull,
  GITHUB_WIP,
  combinedStatus,
  mapChangedFile,
  mapComment,
  mapIssue,
  mapLabel,
  mapPull,
  mapReview,
  readAllPages,
  type GhReview,
} from './read.ts';

const apiBase = 'https://api.github.com';
// owner/name as GitHub allows them in lower case. The name goes into a URL path, so "." and ".." are refused too (they would leave /repos/).
const repositoryShape = /^[a-z0-9._-]+\/[a-z0-9._-]+$/;
const positiveText = /^[1-9][0-9]{0,15}$/;
const commitText = /^[a-f0-9]{40,64}$/;

export interface GitHubTransportConfig {
  token?: string;
  timeoutMs: number;
  baseUrl?: string;
}

function repositoryOrThrow(repository: string): string {
  const parts = repository.split('/');
  if (!repositoryShape.test(repository) || parts.some((part) => part === '.' || part === '..'))
    throw new Error('github_repository_invalid');
  return repository;
}

// An id or attempt number goes into a URL path; only a plain positive integer is let through.
function positiveTextOrThrow(value: unknown, error: string): string {
  const text = String(value);
  if (!positiveText.test(text) || !Number.isSafeInteger(Number(text))) throw new Error(error);
  return text;
}

// The transport: calls under the repository's /repos/ path, with the token as a bearer when one is given. A write (any method but GET) is
// stopped by DRY_RUN before any request, and is recorded for the dry-run log instead. Failures name the method, the path and the status;
// the token is never part of an error, a path or a log line.
export interface GitHubTransportOptions extends GitHubTransportConfig {
  dryRun?: boolean;
  dryRunRepos?: Set<string>;
}

export function githubTransport(config: GitHubTransportOptions, send: Fetch, dry: DryLog = new DryLog()): Transport {
  const base = config.baseUrl ?? apiBase;
  return async (repository, method, path, body, _maxBytes, readPaging) => {
    if (isWrite(method) && isDry(config as Pick<Config, 'dryRun' | 'dryRunRepos'>, repository)) {
      dry.record(repository, method, path, body);
      return { id: 0, dry_run: true };
    }
    const url = base + (repository ? '/repos/' + repositoryOrThrow(repository) : '') + path;
    const headers: Record<string, string> = { accept: 'application/vnd.github+json' };
    if (config.token !== undefined) headers.authorization = 'Bearer ' + config.token;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await send(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      timeoutMs: config.timeoutMs,
    });
    if (!response.ok) throw new Error(method + ' ' + path + ' -> HTTP ' + response.status);
    readPaging?.({
      total: null,
      next: /rel\s*=\s*(?:"[^"]*\bnext\b|next\b)/i.test(response.headers.get('link') ?? ''),
    });
    return response.json().catch(() => null);
  };
}

// An object answer; anything else is a broken answer and throws, so a read never returns a value of the wrong shape.
function objectAnswer<T>(value: Json | null, what: string): T {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('github_answer_invalid ' + what);
  return value as unknown as T;
}

// A repository path (a file path, or a git ref such as heads/feature/x): each segment is encoded, the slashes between them are kept.
function encodePath(path: string): string {
  if (path === '' || path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..'))
    throw new Error('github_path_invalid');
  return path.split('/').map(encodeURIComponent).join('/');
}

// A branch or tag name, without its refs/heads/ or refs/tags/ prefix (the caller adds the one it means). The slashes of the name are
// encoded too, as the branch deletion has always sent them.
function refPath(name: string): string {
  if (name === '' || name.startsWith('refs/')) throw new Error('github_ref_invalid');
  return encodeURIComponent(name);
}

// The commit a contents write made, as GitHub names it; null when the answer does not name one (a dry run answers without it).
function commitIdOf(answer: Json): string | null {
  const sha = answer?.commit?.sha;
  return typeof sha === 'string' ? sha : null;
}

// One timeline entry of an issue or pull request: only label changes count, the others are skipped.
function githubLabelEntry(entry: unknown): LabelEntry {
  if (typeof entry !== 'object' || entry === null) return null;
  const item = entry as {
    id?: unknown;
    event?: unknown;
    label?: { name?: unknown } | null;
    actor?: { login?: unknown } | null;
    created_at?: unknown;
  };
  if (item.event !== 'labeled' && item.event !== 'unlabeled') return 'skip';
  const at = timeOf(item.created_at);
  if (
    typeof item.id !== 'number' ||
    !Number.isSafeInteger(item.id) ||
    typeof item.label?.name !== 'string' ||
    at === null
  )
    return null;
  if (item.actor !== undefined && item.actor !== null && typeof item.actor.login !== 'string') return null;
  return {
    id: item.id,
    action: item.event === 'labeled' ? 'add' : 'remove',
    label: item.label.name,
    // Logins compare in lower case, as the agent login does.
    actor: typeof item.actor?.login === 'string' ? item.actor.login.toLowerCase() : null,
    at,
  };
}

// The API an agent calls itself, for the prompts: the same REST API as ForgeHands uses, with the base in the agent's GITHUB_URL secret.
export function githubAgentApi(repository: string): AgentApi {
  const api = '$GITHUB_URL/repos/' + repository;
  return {
    name: 'GitHub',
    workflows: '.github/workflows',
    secrets: 'the GITHUB_TOKEN and GITHUB_URL secrets',
    issue: (number) => api + '/issues/' + number,
    issueComments: (number) => api + '/issues/' + number + '/comments',
    pullComments: (number) => api + '/issues/' + number + '/comments',
    pull: (number) => api + '/pulls/' + number,
    pullDiff: (number) => api + '/pulls/' + number,
    pullReviews: (number) => api + '/pulls/' + number + '/reviews',
    pulls: () => api + '/pulls?state=all',
    labels: () => api + '/labels',
    issueLabels: (number) => api + '/issues/' + number + '/labels',
    pullLabels: (number) => api + '/issues/' + number + '/labels',
    // GitHub names a label in its URL, not by an id.
    issueLabel: (number, name) => api + '/issues/' + number + '/labels/' + name,
    pullLabel: (number, name) => api + '/issues/' + number + '/labels/' + name,
    addLabelsBody: '{"labels":["<label name>"]}',
    addLabelsMethod: 'POST',
    removeLabelMethod: 'DELETE',
    closeBody: '{"state":"closed"}',
    closeMethod: 'PATCH',
    issues: () => api + '/issues',
    issueCreateBody: '{"title":"<title>","body":"<body>","labels":["<label name>"]}',
    dependencyAdd: (number) => api + '/issues/' + number + '/dependencies/blocked_by',
    dependencyBody: '{"issue_id":<the internal id of the issue it depends on, from GET ' + api + '/issues/<number>>}',
  };
}

const GITHUB_MERGE_METHODS = new Set(['merge', 'squash', 'rebase']);
const GITHUB_REVIEW_EVENT: Partial<Record<ReviewVerdict, string>> = {
  approve: 'APPROVE',
  request_changes: 'REQUEST_CHANGES',
  comment: 'COMMENT',
};

export class GitHubForge implements Forge {
  readonly kind = 'github' as const;
  private readonly call: Transport;

  agent(repository: string): AgentApi {
    return githubAgentApi(repository);
  }

  constructor(call: Transport) {
    this.call = call;
  }

  // One GET of a list, with whether the forge says a later page exists.
  private async read(repository: string, path: string): Promise<PagedRead> {
    let next = false;
    const body: Json = await this.call(repository, 'GET', path, undefined, undefined, (paging) => {
      next = paging.next;
    });
    return { body, total: null, next };
  }

  // Webhooks (see ./webhook.ts): the signature is X-Hub-Signature-256, the event name and delivery id come from GitHub's own headers.
  readonly webhookPath: string = '/webhooks/github';

  verifyWebhook(secret: string, raw: Buffer, headers: IncomingHttpHeaders): boolean {
    return verifyGitHubSignature(secret, raw, headers['x-hub-signature-256']);
  }

  eventName(headers: IncomingHttpHeaders): unknown {
    return headers['x-github-event'];
  }

  deliveryId(headers: IncomingHttpHeaders, raw: Buffer, event: unknown): string {
    return githubDeliveryId(headers, raw, event);
  }

  normalizeEvent(
    event: unknown,
    payload: Json,
    allowedRepos: Set<string>,
    labels: string[],
    options: NormalizeOptions,
  ): NormalizedEvent | null {
    return normalizeGitHubEvent(event, payload, allowedRepos, labels, options);
  }

  // Writes. Each one is a call through the transport, so DRY_RUN stops it there. Comments and labels of an issue and a pull request are one
  // resource on GitHub, so `on` does not change the call.
  async updateBranch(repository: string, number: number): Promise<UpdateBranchResult> {
    const path = '/pulls/' + positiveTextOrThrow(number, 'github_number_invalid') + '/update-branch';
    try {
      await this.call(repository, 'PUT', path, {});
      return 'updated';
    } catch (error) {
      // GitHub answers 422 when the branch cannot be merged cleanly; 409 is the same refusal on other forges.
      if (/-> HTTP (?:409|422)\b/.test(error.message)) return 'conflict';
      throw error;
    }
  }

  async mergePull(repository: string, number: number, { method, headSha, deleteBranch }: MergeOptions): Promise<void> {
    const n = positiveTextOrThrow(number, 'github_number_invalid');
    if (!GITHUB_MERGE_METHODS.has(method)) throw new Error('github_merge_method_unsupported ' + method);
    if (!commitText.test(headSha)) throw new Error('github_head_sha_invalid');
    // GitHub's merge takes the head commit as `sha`, so a head that moved since the check is refused by the forge itself.
    await this.call(repository, 'PUT', '/pulls/' + n + '/merge', { sha: headSha, merge_method: method });
    if (!deleteBranch) return;
    // GitHub does not delete the head branch in the merge call; the branch of a fork is somebody else's and stays.
    const pr = await this.getPull(repository, number);
    if ((pr.head.repo?.full_name ?? '').toLowerCase() !== repository.toLowerCase()) return;
    await this.call(repository, 'DELETE', '/git/refs/heads/' + refPath(pr.head.ref)).catch((error) => {
      if (!/-> HTTP 404\b/.test(error.message)) throw error;
    });
  }

  async closePull(repository: string, number: number): Promise<void> {
    await this.call(repository, 'PATCH', '/pulls/' + positiveTextOrThrow(number, 'github_number_invalid'), {
      state: 'closed',
    });
  }

  async setPullTitle(repository: string, number: number, title: string): Promise<void> {
    await this.call(repository, 'PATCH', '/pulls/' + positiveTextOrThrow(number, 'github_number_invalid'), { title });
  }

  async submitReview(
    repository: string,
    number: number,
    verdict: ReviewVerdict,
    body: string,
    commitSha?: string,
  ): Promise<void> {
    const event = GITHUB_REVIEW_EVENT[verdict];
    if (!event) throw new Error('github_review_verdict_invalid');
    await this.call(repository, 'POST', '/pulls/' + positiveTextOrThrow(number, 'github_number_invalid') + '/reviews', {
      event,
      body,
      ...(commitSha ? { commit_id: commitSha } : {}),
    });
  }

  async closeIssue(repository: string, number: number): Promise<void> {
    await this.call(repository, 'PATCH', '/issues/' + positiveTextOrThrow(number, 'github_number_invalid'), {
      state: 'closed',
    });
  }

  async reopenIssue(repository: string, number: number): Promise<void> {
    await this.call(repository, 'PATCH', '/issues/' + positiveTextOrThrow(number, 'github_number_invalid'), {
      state: 'open',
    });
  }

  async updateIssueBody(repository: string, number: number, body: string): Promise<void> {
    await this.call(repository, 'PATCH', '/issues/' + positiveTextOrThrow(number, 'github_number_invalid'), { body });
  }

  async addComment(repository: string, number: number, body: string, _on?: Subject): Promise<void> {
    await this.call(
      repository,
      'POST',
      '/issues/' + positiveTextOrThrow(number, 'github_number_invalid') + '/comments',
      { body },
    );
  }

  // GitHub names a label by its name; the colour is set only when the label is created.
  async findOrCreateLabel(repository: string, name: string, color: string): Promise<Label> {
    const path = '/labels/' + encodeURIComponent(name);
    try {
      const found = objectAnswer<GhLabel>(await this.call(repository, 'GET', path), path);
      return mapLabel(found);
    } catch (error) {
      if (!/-> HTTP 404\b/.test(error.message)) throw error;
    }
    const created = objectAnswer<GhLabel>(await this.call(repository, 'POST', '/labels', { name, color }), '/labels');
    return mapLabel(created);
  }

  async addLabels(repository: string, number: number, labels: Label[], _on?: Subject): Promise<void> {
    await this.call(repository, 'POST', '/issues/' + positiveTextOrThrow(number, 'github_number_invalid') + '/labels', {
      labels: labels.map((label) => label.name),
    });
  }

  async removeLabel(repository: string, number: number, label: Label, _on?: Subject): Promise<void> {
    const path =
      '/issues/' + positiveTextOrThrow(number, 'github_number_invalid') + '/labels/' + encodeURIComponent(label.name);
    await this.call(repository, 'DELETE', path).catch((error) => {
      // A label that is not on the issue any more is the state the caller wants.
      if (!/-> HTTP 404\b/.test(error.message)) throw error;
    });
  }

  // Dependencies: GitHub's own blocked-by links between issues of the repository.
  async dependencies(
    repository: string,
    number: number,
    pagination?: { page: number; limit: number },
  ): Promise<Issue[]> {
    const path = '/issues/' + positiveTextOrThrow(number, 'github_number_invalid') + '/dependencies/blocked_by';
    if (pagination) {
      const search = new URLSearchParams({
        per_page: String(Math.min(pagination.limit, 100)),
        page: String(pagination.page),
      });
      const got = await this.listPage<GhIssue>(repository, path + '?' + search.toString());
      return got.items.map(mapIssue);
    }
    const items = await readAllPages(
      async (page) => {
        const got = await this.listPage<GhIssue>(repository, path + '?per_page=100&page=' + page);
        return { items: got.items, next: got.items.length === 100 };
      },
      20,
      path,
    );
    return items.map(mapIssue);
  }

  async blocks(repository: string, number: number): Promise<Issue[]> {
    const path = '/issues/' + positiveTextOrThrow(number, 'github_number_invalid') + '/dependencies/blocking';
    const items = await readAllPages(
      async (page) => {
        const got = await this.listPage<GhIssue>(repository, path + '?per_page=100&page=' + page);
        return { items: got.items, next: got.items.length === 100 };
      },
      20,
      path,
    );
    return items.map(mapIssue);
  }

  // GitHub links issues by their internal id, not their number, so the id is read first.
  async addDependency(repository: string, number: number, dependsOn: number): Promise<void> {
    const target = objectAnswer<{ id?: number }>(
      await this.call(repository, 'GET', '/issues/' + positiveTextOrThrow(dependsOn, 'github_number_invalid')),
      'issue',
    );
    if (typeof target.id !== 'number') throw new Error('github_answer_invalid issue id');
    await this.call(
      repository,
      'POST',
      '/issues/' + positiveTextOrThrow(number, 'github_number_invalid') + '/dependencies/blocked_by',
      {
        issue_id: target.id,
      },
    );
  }

  // Reviews. GitHub's states are mapped to the names the core reads (APPROVED, REQUEST_CHANGES, COMMENT); a dismissed review keeps its state
  // and is marked dismissed.
  async listReviews(repository: string, number: number): Promise<Review[]> {
    const path = '/pulls/' + positiveTextOrThrow(number, 'github_number_invalid') + '/reviews';
    const items = await readAllPages(
      async (page) => {
        const got = await this.listPage<GhReview>(repository, path + '?per_page=100&page=' + page);
        return { items: got.items, next: got.items.length === 100 };
      },
      20,
      path,
    );
    return items.map(mapReview);
  }

  async listReviewComments(repository: string, number: number, reviewId: Review['id']): Promise<Comment[]> {
    const path =
      '/pulls/' +
      positiveTextOrThrow(number, 'github_number_invalid') +
      '/reviews/' +
      positiveTextOrThrow(reviewId, 'github_review_id_invalid') +
      '/comments';
    const items = await readAllPages(
      async (page) => {
        const got = await this.listPage<GhComment>(repository, path + '?per_page=100&page=' + page);
        return { items: got.items, next: got.items.length === 100 };
      },
      20,
      path,
    );
    return items.map(mapComment);
  }

  // Reads. Each answer is mapped by ./read.ts; a list is read in full or the call throws, so a partial list never looks complete.
  async getRepository(repository: string): Promise<{ full_name?: string; default_branch: string }> {
    const body = objectAnswer<{ full_name?: string; default_branch?: string }>(
      await this.call(repository, 'GET', ''),
      'repository',
    );
    if (typeof body.default_branch !== 'string') throw new Error('github_answer_invalid repository');
    return { full_name: body.full_name?.toLowerCase(), default_branch: body.default_branch };
  }

  async getPull(repository: string, number: number): Promise<PullRequest> {
    const path = '/pulls/' + positiveTextOrThrow(number, 'github_number_invalid');
    return mapPull(objectAnswer<GhPull>(await this.call(repository, 'GET', path), path));
  }

  async listPulls(repository: string, options: ListPullsOptions): Promise<PullRequest[]> {
    const search = new URLSearchParams({
      state: options.state,
      per_page: String(Math.min(options.limit, 100)),
      page: String(options.page ?? 1),
      sort: options.sort === 'recentupdate' ? 'updated' : 'created',
      direction: 'desc',
    });
    const page = await this.listPage<GhPull>(repository, '/pulls?' + search.toString());
    return page.items.map(mapPull);
  }

  async pullFiles(repository: string, number: number, limit: number, page = 1): Promise<ChangedFile[]> {
    const path = '/pulls/' + positiveTextOrThrow(number, 'github_number_invalid') + '/files';
    const search = new URLSearchParams({ per_page: String(Math.min(limit, 100)), page: String(page) });
    const got = await this.listPage<{ filename: string; previous_filename?: string }>(
      repository,
      path + '?' + search.toString(),
    );
    return got.items.slice(0, limit).map(mapChangedFile);
  }

  // GitHub returns at most 300 changed files of a comparison; a comparison that reaches that count is not complete, so it throws.
  async compare(repository: string, base: string, head: string): Promise<Compare> {
    const path = '/compare/' + encodeURIComponent(base) + '...' + encodeURIComponent(head);
    const body = objectAnswer<{ total_commits?: number; files?: { filename: string; previous_filename?: string }[] }>(
      await this.call(repository, 'GET', path),
      path,
    );
    const files = body.files ?? [];
    if (files.length >= 300) throw new Error('github_compare_incomplete');
    return { total_commits: body.total_commits, files: files.map(mapChangedFile) };
  }

  isWip(title: string): boolean {
    return GITHUB_WIP.test(title);
  }

  stripWip(title: string): string {
    return title.replace(GITHUB_WIP, '');
  }

  async branchTip(repository: string, branch: string): Promise<string | null> {
    try {
      const body = objectAnswer<{ commit?: { sha?: string } }>(
        await this.call(repository, 'GET', '/branches/' + encodeURIComponent(branch)),
        'branch',
      );
      return body.commit?.sha ?? null;
    } catch (error) {
      if (/-> HTTP 404\b/.test(error.message)) return null;
      throw error;
    }
  }

  async commitStatus(repository: string, sha: string): Promise<CommitStatus> {
    if (!commitText.test(sha)) throw new Error('github_head_sha_invalid');
    const statuses = await readAllPages(
      async (page) => {
        const body = objectAnswer<{ statuses?: GhLegacyStatus[] }>(
          await this.call(repository, 'GET', '/commits/' + sha + '/status?per_page=100&page=' + page),
          'status',
        );
        const items = body.statuses ?? [];
        return { items, next: items.length === 100 };
      },
      20,
      'statuses of ' + sha,
    );
    const checks = await readAllPages(
      async (page) => {
        const body = objectAnswer<{ check_runs?: GhCheckRun[] }>(
          await this.call(repository, 'GET', '/commits/' + sha + '/check-runs?per_page=100&page=' + page),
          'check-runs',
        );
        const items = body.check_runs ?? [];
        return { items, next: items.length === 100 };
      },
      20,
      'check runs of ' + sha,
    );
    return combinedStatus(sha, statuses, checks);
  }

  async commitTime(repository: string, sha: string): Promise<string | null> {
    if (!commitText.test(sha)) throw new Error('github_head_sha_invalid');
    const body = objectAnswer<{ commit?: { committer?: { date?: string } } }>(
      await this.call(repository, 'GET', '/commits/' + sha),
      'commit',
    );
    return body.commit?.committer?.date ?? null;
  }

  async getIssue(repository: string, number: number): Promise<Issue> {
    const path = '/issues/' + positiveTextOrThrow(number, 'github_number_invalid');
    return mapIssue(objectAnswer<GhIssue>(await this.call(repository, 'GET', path), path));
  }

  async listComments(repository: string, number: number, limit: number, _on?: Subject, page = 1): Promise<Comment[]> {
    const path = '/issues/' + positiveTextOrThrow(number, 'github_number_invalid') + '/comments';
    const search = new URLSearchParams({ per_page: String(Math.min(limit, 100)), page: String(page) });
    const got = await this.listPage<GhComment>(repository, path + '?' + search.toString());
    return got.items.map(mapComment);
  }

  // Labels of an issue or pull request (GitHub keeps one list for both), read in full.
  async labelsOf(repository: string, number: number, _on?: Subject): Promise<Label[]> {
    const path = '/issues/' + positiveTextOrThrow(number, 'github_number_invalid') + '/labels';
    const labels = await readAllPages(
      async (page) => {
        const got = await this.listPage<GhLabel>(repository, path + '?per_page=100&page=' + page);
        return { items: got.items, next: got.items.length === 100 };
      },
      20,
      path,
    );
    return labels.map(mapLabel);
  }

  async listTags(repository: string): Promise<string[]> {
    const tags = await readAllPages(
      async (page) => {
        const got = await this.listPage<{ name: string }>(repository, '/tags?per_page=100&page=' + page);
        return { items: got.items, next: got.items.length === 100 };
      },
      100,
      'tags',
    );
    return tags.map((tag) => tag.name);
  }

  // One page of a list answer, with whether the forge says a later page exists.
  private async listPage<T>(repository: string, path: string): Promise<{ items: T[]; next: boolean }> {
    let next = false;
    const body = await this.call(repository, 'GET', path, undefined, undefined, (paging) => {
      next = paging.next;
    });
    if (!Array.isArray(body)) throw new Error('github_answer_invalid ' + path);
    return { items: body as unknown as T[], next };
  }

  async actionRunsOf(
    repository: string,
    query: { ref: string; headSha: string; workflowId: string; limit: number },
  ): Promise<PagedRead> {
    const repo = repositoryOrThrow(repository);
    const workflowId = positiveTextOrThrow(query.workflowId, 'github_workflow_id_invalid');
    // The caller names the ref as refs/heads/<branch>; GitHub's branch filter takes the bare name.
    const branch = query.ref.startsWith('refs/heads/') ? query.ref.slice('refs/heads/'.length) : query.ref;
    if (branch === '') throw new Error('github_branch_invalid');
    if (!commitText.test(query.headSha)) throw new Error('github_head_sha_invalid');
    const limit = positiveTextOrThrow(query.limit, 'github_limit_invalid');
    const search = new URLSearchParams({
      event: 'push',
      branch,
      head_sha: query.headSha,
      per_page: limit,
      page: '1',
    });
    return this.read(repo, '/actions/workflows/' + workflowId + '/runs?' + search.toString());
  }

  async actionRunJobList(repository: string, runId: string, attempt?: number): Promise<PagedRead> {
    const repo = repositoryOrThrow(repository);
    // GitHub keeps the jobs per attempt, so a run without its attempt number cannot name a job list.
    if (attempt === undefined) throw new Error('github_attempt_required');
    const run = positiveTextOrThrow(runId, 'github_run_id_invalid');
    const attemptText = positiveTextOrThrow(attempt, 'github_attempt_invalid');
    return this.read(repo, '/actions/runs/' + run + '/attempts/' + attemptText + '/jobs?per_page=100&page=1');
  }

  // Phase 4: the optional members. A list is read in full or the call throws; a value GitHub did not send in the shape the core needs
  // throws too. Members GitHub cannot answer faithfully (action run rows in the Forgejo shape, fingerprints of deploy keys, release
  // planning, push mirrors) are not defined here, so the core refuses those paths.

  // The login of the token's user, in lower case, as the agent's own identity.
  async agentLogin(): Promise<string | null> {
    const body = objectAnswer<{ login?: unknown }>(await this.call('', 'GET', '/user'), 'user');
    if (typeof body.login !== 'string' || body.login === '') throw new Error('github_answer_invalid user');
    return body.login.toLowerCase();
  }

  // The contents API answers 404 for a missing path; a folder answers with a list, and a 200 with no body is not an answer.
  private async contentAt(repository: string, path: string, ref?: string): Promise<Json | null> {
    const query = ref === undefined ? '' : '?ref=' + encodeURIComponent(ref);
    let answer: Json;
    try {
      answer = await this.call(repository, 'GET', '/contents/' + encodePath(path) + query);
    } catch (error) {
      if (/-> HTTP 404\b/.test(error.message)) return null;
      throw error;
    }
    if (answer === null || answer === undefined) throw new Error('github_answer_invalid ' + path);
    return answer;
  }

  async commitParents(repository: string, sha: string): Promise<string[]> {
    if (!commitText.test(sha)) throw new Error('github_head_sha_invalid');
    const body = objectAnswer<{ parents?: { sha?: unknown }[] }>(
      await this.call(repository, 'GET', '/commits/' + sha),
      'commit',
    );
    if (!Array.isArray(body.parents)) throw new Error('github_answer_invalid parents');
    return body.parents.map((parent) => {
      if (typeof parent?.sha !== 'string') throw new Error('github_answer_invalid parents');
      return parent.sha;
    });
  }

  // A missing folder means no workflows; any other answer that is not a folder listing throws, so "unknown" never reads as "no CI".
  async hasWorkflows(repository: string, sha: string): Promise<boolean> {
    if (!commitText.test(sha)) throw new Error('github_head_sha_invalid');
    const listing = await this.contentAt(repository, '.github/workflows', sha);
    if (listing === null) return false;
    if (!Array.isArray(listing)) throw new Error('github_answer_invalid .github/workflows');
    return listing.length > 0;
  }

  // A folder is not a file: only a file at the path counts.
  async fileExists(repository: string, path: string, ref?: string): Promise<boolean> {
    const answer = await this.contentAt(repository, path, ref);
    if (answer === null || Array.isArray(answer)) return false;
    return answer.type === 'file';
  }

  // The file as the contents API sends it: base64 text, the same form Forgejo answers with.
  async readFile(repository: string, path: string, ref: string): Promise<FileAt | null> {
    const answer = await this.contentAt(repository, path, ref);
    if (answer === null) return null;
    if (Array.isArray(answer) || answer.type !== 'file') throw new Error('github_not_a_file ' + path);
    if (typeof answer.sha !== 'string' || answer.encoding !== 'base64' || typeof answer.content !== 'string')
      throw new Error('github_answer_invalid ' + path);
    return { sha: answer.sha, content: answer.content.replace(/\n/g, '') };
  }

  // Best effort: a file that is missing, forbidden, too big or not UTF-8 text is simply absent (null).
  async readKnowledgeFile(repository: string, path: string, commit: string, maxBytes: number): Promise<string | null> {
    if (!isKnowledgeRequest(path, commit, maxBytes)) return null;
    let answer: Json | null;
    try {
      answer = await this.contentAt(repository, path, commit);
    } catch (error) {
      if (/-> HTTP 403\b/.test(error.message)) return null;
      throw error;
    }
    if (answer === null || Array.isArray(answer)) return null;
    if (
      answer.type !== 'file' ||
      answer.path !== path ||
      typeof answer.size !== 'number' ||
      answer.size > maxBytes ||
      answer.encoding !== 'base64' ||
      typeof answer.content !== 'string'
    )
      return null;
    const bytes = decodeBase64(answer.content);
    return bytes === null ? null : decodeKnowledgeText(bytes, maxBytes);
  }

  // A new branch starts at the tip of the branch the write names; the write then goes to the new branch only.
  async writeFile(repository: string, path: string, change: FileWrite): Promise<string | null> {
    let branch = change.branch;
    if (change.newBranch !== undefined) {
      const tip = await this.branchTip(repository, change.branch);
      if (tip === null) throw new Error('github_branch_missing ' + change.branch);
      await this.call(repository, 'POST', '/git/refs', { ref: 'refs/heads/' + change.newBranch, sha: tip });
      branch = change.newBranch;
    }
    const answer = await this.call(repository, 'PUT', '/contents/' + encodePath(path), {
      message: change.message,
      content: change.content,
      branch,
      ...(change.sha ? { sha: change.sha } : {}),
    });
    return commitIdOf(answer);
  }

  async deleteFile(repository: string, path: string, change: FileDelete): Promise<string | null> {
    const answer = await this.call(repository, 'DELETE', '/contents/' + encodePath(path), {
      message: change.message,
      branch: change.branch,
      sha: change.sha,
    });
    return commitIdOf(answer);
  }

  async createIssue(repository: string, title: string, body: string): Promise<Issue> {
    return mapIssue(objectAnswer<GhIssue>(await this.call(repository, 'POST', '/issues', { title, body }), '/issues'));
  }

  // GitHub's issue list also names pull requests; they are not issues here.
  async listIssues(
    repository: string,
    options: { state: 'open' | 'closed' | 'all'; limit: number; page: number },
  ): Promise<Issue[]> {
    const search = new URLSearchParams({
      state: options.state,
      per_page: String(Math.min(options.limit, 100)),
      page: String(options.page),
    });
    const got = await this.listPage<GhIssue>(repository, '/issues?' + search.toString());
    return got.items.filter((item) => item.pull_request === undefined).map(mapIssue);
  }

  async issuesWithLabel(repository: string, label: string, limit: number): Promise<Issue[]> {
    // GitHub separates the labels of its filter with commas, so a name that holds one cannot be asked for.
    if (label === '' || label.includes(',')) throw new Error('github_label_invalid');
    const search = new URLSearchParams({
      state: 'open',
      labels: label,
      per_page: String(Math.min(limit, 100)),
      page: '1',
    });
    const got = await this.listPage<GhIssue>(repository, '/issues?' + search.toString());
    return got.items.filter((item) => item.pull_request === undefined).map(mapIssue);
  }

  // The labels as GitHub sends them; the caller checks the shape.
  async labelInventoryPage(repository: string, page: number, limit: number): Promise<unknown> {
    const search = new URLSearchParams({ per_page: String(Math.min(limit, 100)), page: String(page) });
    const got = await this.listPage<unknown>(repository, '/labels?' + search.toString());
    return got.items;
  }

  // The issue timeline holds the label changes; the events API keeps them for issues and pull requests alike.
  labelEvents(repository: string, number: number, _on?: Subject): Promise<LabelEvent[] | null> {
    const path = '/issues/' + positiveTextOrThrow(number, 'github_number_invalid') + '/events';
    return readLabelEventPages(
      (page) => this.call(repository, 'GET', path + '?per_page=100&page=' + page),
      100,
      githubLabelEntry,
    );
  }

  async listIssueCommentPage(
    repository: string,
    number: number,
    limit: number,
    page: number,
  ): Promise<{ comments: Comment[]; hasMore: boolean }> {
    const search = new URLSearchParams({ per_page: String(Math.min(limit, 100)), page: String(page) });
    const got = await this.listPage<GhComment>(
      repository,
      '/issues/' + positiveTextOrThrow(number, 'github_number_invalid') + '/comments?' + search.toString(),
    );
    return { comments: got.items.map(mapComment), hasMore: got.next };
  }

  // Comments of an issue and of a pull request are one list on GitHub.
  listDiscussionPage(
    repository: string,
    number: number,
    _on: Subject,
    limit: number,
    page: number,
  ): Promise<{ comments: Comment[]; hasMore: boolean }> {
    return this.listIssueCommentPage(repository, number, limit, page);
  }

  // The milestone named `version`, created when it is missing. Read back: a create whose answer was lost is confirmed or refused here.
  async ensureMilestone(repository: string, version: string): Promise<number> {
    const found = await this.findMilestone(repository, version);
    if (found !== null) return found;
    await this.call(repository, 'POST', '/milestones', { title: version, state: 'open' });
    const after = await this.findMilestone(repository, version);
    if (after === null) throw new Error('github_milestone_unconfirmed');
    return after;
  }

  private async findMilestone(repository: string, title: string): Promise<number | null> {
    const path = '/milestones?state=open';
    const items = await readAllPages(
      async (page) => {
        const got = await this.listPage<{ number?: unknown; title?: unknown }>(
          repository,
          path + '&per_page=100&page=' + page,
        );
        return { items: got.items, next: got.next };
      },
      20,
      path,
    );
    const matches = items.filter((item) => item.title === title);
    if (matches.length > 1) throw new Error('github_milestone_ambiguous');
    const number = matches[0]?.number;
    if (matches.length === 0) return null;
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0)
      throw new Error('github_answer_invalid milestone');
    return number;
  }

  // Creates the issue in the milestone and reads it back: its number is returned only when the forge confirms the milestone.
  async createMilestonedIssue(repository: string, title: string, body: string, milestone: number): Promise<number> {
    const created = objectAnswer<{ number?: unknown }>(
      await this.call(repository, 'POST', '/issues', { title, body, milestone }),
      '/issues',
    );
    if (typeof created.number !== 'number') throw new Error('github_answer_invalid issue number');
    const back = objectAnswer<GhIssue & { milestone?: { number?: unknown } | null }>(
      await this.call(repository, 'GET', '/issues/' + positiveTextOrThrow(created.number, 'github_number_invalid')),
      'issue',
    );
    if (back.title !== title || back.milestone?.number !== milestone) throw new Error('github_milestone_unconfirmed');
    return created.number;
  }

  // Opens a draft: GitHub keeps the head branch and the base as named, so the caller's read-back sees them.
  async createPull(
    repository: string,
    input: { head: string; base: string; title: string; body: string },
  ): Promise<void> {
    await this.call(repository, 'POST', '/pulls', {
      head: input.head,
      base: input.base,
      title: input.title,
      body: input.body,
      draft: true,
    });
  }

  // Every pull request (any state) whose head is this branch of the repository: complete, or it throws.
  async pullsByHead(repository: string, head: string): Promise<Json[]> {
    const owner = repositoryOrThrow(repository).split('/')[0];
    const path = '/pulls?state=all&head=' + encodeURIComponent(owner + ':' + head);
    return readAllPages(
      async (page) => {
        const got = await this.listPage<Json>(repository, path + '&per_page=100&page=' + page);
        return { items: got.items, next: got.next };
      },
      20,
      path,
    );
  }

  // 'gone' when the branch did not exist any more.
  async removeBranch(repository: string, branch: string): Promise<'deleted' | 'gone'> {
    try {
      await this.call(repository, 'DELETE', '/git/refs/heads/' + refPath(branch));
      return 'deleted';
    } catch (error) {
      if (/-> HTTP 404\b/.test(error.message)) return 'gone';
      throw error;
    }
  }

  // The commit a tag points at. An annotated tag points at a tag object, which names the commit; a prefix of other tags' names is not
  // this tag, so such a list answer is read for the exact name only.
  async tagCommit(repository: string, tag: string): Promise<string | null> {
    const path = '/git/ref/tags/' + refPath(tag);
    let answer: Json;
    try {
      answer = await this.call(repository, 'GET', path);
    } catch (error) {
      if (/-> HTTP 404\b/.test(error.message)) return null;
      throw error;
    }
    const ref = Array.isArray(answer) ? answer.find((item) => item?.ref === 'refs/tags/' + tag) : answer;
    if (!ref) return null;
    const object = ref.object as { type?: unknown; sha?: unknown } | undefined;
    if (typeof object?.sha !== 'string' || !commitText.test(object.sha)) throw new Error('github_answer_invalid tag');
    if (object.type === 'commit') return object.sha;
    if (object.type !== 'tag') throw new Error('github_answer_invalid tag');
    const tagObject = objectAnswer<{ object?: { type?: unknown; sha?: unknown } }>(
      await this.call(repository, 'GET', '/git/tags/' + object.sha),
      'tag object',
    );
    if (
      tagObject.object?.type !== 'commit' ||
      typeof tagObject.object.sha !== 'string' ||
      !commitText.test(tagObject.object.sha)
    )
      throw new Error('github_answer_invalid tag object');
    return tagObject.object.sha;
  }

  // A lightweight tag; the caller reads it back to confirm it.
  async createTag(repository: string, tag: string, commitSha: string): Promise<void> {
    if (!commitText.test(commitSha)) throw new Error('github_head_sha_invalid');
    await this.call(repository, 'POST', '/git/refs', { ref: 'refs/tags/' + refPath(tag), sha: commitSha });
  }

  // The release of a tag as GitHub sends it, or null when there is none.
  async releaseByTag(repository: string, tag: string): Promise<Json | null> {
    try {
      return objectAnswer<Json>(
        await this.call(repository, 'GET', '/releases/tags/' + encodeURIComponent(tag)),
        'release',
      );
    } catch (error) {
      if (/-> HTTP 404\b/.test(error.message)) return null;
      throw error;
    }
  }

  // A published release (not a draft) for the tag at the commit.
  async createRelease(
    repository: string,
    input: { tag: string; commitSha: string; name: string; body: string; prerelease: boolean },
  ): Promise<void> {
    if (!commitText.test(input.commitSha)) throw new Error('github_head_sha_invalid');
    await this.call(repository, 'POST', '/releases', {
      tag_name: input.tag,
      target_commitish: input.commitSha,
      name: input.name,
      body: input.body,
      prerelease: input.prerelease,
      draft: false,
    });
  }

  // GitHub answers a dispatch with 204 and no body, so the run it started is not named: the answer is null.
  async dispatchWorkflow(repository: string, workflow: string, ref: string, inputs: Json): Promise<Json | null> {
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    if (branch === '') throw new Error('github_branch_invalid');
    return this.call(repository, 'POST', '/actions/workflows/' + encodeURIComponent(workflow) + '/dispatches', {
      ref: branch,
      inputs,
    });
  }

  async rerunRun(repository: string, runId: number | string): Promise<void> {
    await this.call(
      repository,
      'POST',
      '/actions/runs/' + positiveTextOrThrow(runId, 'github_run_id_invalid') + '/rerun',
    );
  }

  // Forgejo's words for the state of a run: a completed run has its conclusion, a queued one waits, a running one runs.
  async runStatus(repository: string, runId: number | string): Promise<string | null> {
    const run = objectAnswer<{ status?: unknown; conclusion?: unknown }>(
      await this.call(repository, 'GET', '/actions/runs/' + positiveTextOrThrow(runId, 'github_run_id_invalid')),
      'run',
    );
    if (run.status === 'completed') return typeof run.conclusion === 'string' ? run.conclusion : null;
    if (run.status === 'queued') return 'waiting';
    if (run.status === 'in_progress') return 'running';
    return typeof run.status === 'string' ? run.status : null;
  }

  // The commit's statuses as one list (legacy statuses and check runs), paged here: the total is the whole list.
  async commitStatusPage(repository: string, sha: string, page: number, limit: number): Promise<PagedRead> {
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1)
      throw new Error('github_page_invalid');
    const all = await this.commitStatus(repository, sha);
    const rows = all.statuses ?? [];
    const start = (page - 1) * limit;
    return {
      body: { state: all.state, total_count: rows.length, sha, statuses: rows.slice(start, start + limit) },
      total: String(rows.length),
      next: start + limit < rows.length,
    };
  }
}
