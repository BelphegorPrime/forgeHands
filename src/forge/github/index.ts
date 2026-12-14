// PROTOTYPE: a read-only GitHub client for the hotfix mirror check. It is not in FORGES and createForge does not build it, so no
// configuration can route a repository to it. Only the two action run reads are implemented; every other member throws, so it cannot write.
import type { AgentApi, Forge, PagedRead, Transport } from '../../types/forge.ts';
import type { Json, NormalizedEvent } from '../../types.ts';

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
export function githubTransport(config: GitHubTransportConfig, send: typeof fetch = fetch): Transport {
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
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    if (!response.ok) throw new Error(method + ' ' + path + ' -> HTTP ' + response.status);
    readPaging?.({
      total: null,
      next: /rel\s*=\s*(?:"[^"]*\bnext\b|next\b)/i.test(response.headers.get('link') ?? ''),
    });
    return response.json().catch(() => null);
  };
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
  agent(..._args: unknown[]): AgentApi {
    return unsupported();
  }
  get webhookPath(): string {
    return unsupported();
  }
  verifyWebhook(..._args: unknown[]): boolean {
    return unsupported();
  }
  eventName(..._args: unknown[]): unknown {
    return unsupported();
  }
  deliveryId(..._args: unknown[]): string {
    return unsupported();
  }
  normalizeEvent(..._args: unknown[]): NormalizedEvent | null {
    return unsupported();
  }
  getPull(..._args: unknown[]): never {
    return unsupported();
  }
  listPulls(..._args: unknown[]): never {
    return unsupported();
  }
  pullFiles(..._args: unknown[]): never {
    return unsupported();
  }
  compare(..._args: unknown[]): never {
    return unsupported();
  }
  updateBranch(..._args: unknown[]): never {
    return unsupported();
  }
  mergePull(..._args: unknown[]): never {
    return unsupported();
  }
  isWip(..._args: unknown[]): boolean {
    return unsupported();
  }
  stripWip(..._args: unknown[]): string {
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
  commitStatus(..._args: unknown[]): never {
    return unsupported();
  }
  commitTime(..._args: unknown[]): never {
    return unsupported();
  }
  branchTip(..._args: unknown[]): never {
    return unsupported();
  }
  getIssue(..._args: unknown[]): never {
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
  listComments(..._args: unknown[]): never {
    return unsupported();
  }
  addComment(..._args: unknown[]): never {
    return unsupported();
  }
  findOrCreateLabel(..._args: unknown[]): never {
    return unsupported();
  }
  labelsOf(..._args: unknown[]): never {
    return unsupported();
  }
  addLabels(..._args: unknown[]): never {
    return unsupported();
  }
  removeLabel(..._args: unknown[]): never {
    return unsupported();
  }
  listTags(..._args: unknown[]): never {
    return unsupported();
  }
}
