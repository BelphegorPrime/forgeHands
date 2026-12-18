import type { IncomingHttpHeaders } from 'node:http';
// A GitHub client in phases (docs/adr/github-forge.md). Phase 1: the read members are implemented and checked against recorded answers.
// It is not in FORGES yet, so no configuration can route a repository to it. The writes still throw: they come in phase 3.
import type {
  AgentApi,
  ChangedFile,
  Comment,
  Compare,
  CommitStatus,
  Forge,
  Issue,
  Label,
  ListPullsOptions,
  PagedRead,
  PullRequest,
  Subject,
  Transport,
} from '../../types/forge.ts';
import type { Fetch, Json, NormalizedEvent } from '../../types.ts';
import type { NormalizeOptions } from '../../webhook/events.ts';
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
  readAllPages,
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

// The read-only transport: GET calls under the repository's /repos/ path, with the token as a bearer when one is given. Failures name the
// method, the path and the status; the token is never part of an error, a path or a log line.
export function githubTransport(config: GitHubTransportConfig, send: Fetch): Transport {
  const base = config.baseUrl ?? apiBase;
  return async (repository, method, path, _body, _maxBytes, readPaging) => {
    // A write would go through the same transport, so it is refused here before any request is sent.
    if (method !== 'GET') throw new Error('github_prototype_read_only');
    const url = base + (repository ? '/repos/' + repositoryOrThrow(repository) : '') + path;
    const headers: Record<string, string> = { accept: 'application/vnd.github+json' };
    if (config.token !== undefined) headers.authorization = 'Bearer ' + config.token;
    const response = await send(url, {
      method,
      headers,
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

function unsupported(): never {
  throw new Error('github_prototype_unsupported');
}

export class GitHubForge implements Forge {
  readonly kind = 'github' as const;
  private readonly call: Transport;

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

  // Agent prompts for GitHub are not written yet (phase 3, with the writes).
  agent(_repository: string): AgentApi {
    return unsupported();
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

  // Everything below is not part of the prototype. Each throws, so no caller can use it for a read or a write.
  updateBranch(..._args: unknown[]): never {
    return unsupported();
  }
  mergePull(..._args: unknown[]): never {
    return unsupported();
  }
  closePull(..._args: unknown[]): never {
    return unsupported();
  }
  setPullTitle(..._args: unknown[]): never {
    return unsupported();
  }
  listReviews(..._args: unknown[]): never {
    return unsupported();
  }
  listReviewComments(..._args: unknown[]): never {
    return unsupported();
  }
  submitReview(..._args: unknown[]): never {
    return unsupported();
  }
  closeIssue(..._args: unknown[]): never {
    return unsupported();
  }
  updateIssueBody(..._args: unknown[]): never {
    return unsupported();
  }
  reopenIssue(..._args: unknown[]): never {
    return unsupported();
  }
  dependencies(..._args: unknown[]): never {
    return unsupported();
  }
  blocks(..._args: unknown[]): never {
    return unsupported();
  }
  addDependency(..._args: unknown[]): never {
    return unsupported();
  }
  addComment(..._args: unknown[]): never {
    return unsupported();
  }
  findOrCreateLabel(..._args: unknown[]): never {
    return unsupported();
  }
  addLabels(..._args: unknown[]): never {
    return unsupported();
  }
  removeLabel(..._args: unknown[]): never {
    return unsupported();
  }
}
