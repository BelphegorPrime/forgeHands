import type { RiskDiff } from '../../agent/risk-rules.ts';
import { DryLog, isDry, isWrite } from '../../dry.ts';
import { metrics } from '../../metrics.ts';
import type {
  AgentApi,
  ChangedFile,
  Comment,
  CommitStatus,
  Compare,
  FileAt,
  FileDelete,
  FileWrite,
  Forge,
  ForgeKind,
  Issue,
  Label,
  LabelEvent,
  ListPullsOptions,
  MergeOptions,
  PagedRead,
  PullRequest,
  ReleaseProposalTrigger,
  Review,
  ReviewVerdict,
  Subject,
  Transport,
  UpdateBranchResult,
} from '../../types/forge.ts';
import type { Config, Fetch, ForgeAccess, Json } from '../../types.ts';
import { type Decoder, decodeIssue } from '../../utils/decoder.ts';
import { normalizeEvent } from '../../webhook/events.ts';
import { deliveryId, verifyForgejoSignature } from '../../webhook/security.ts';
import {
  decodeBase64,
  decodeKnowledgeText,
  isKnowledgeRequest,
  knowledgeResponseCap,
  readCappedBody,
} from '../knowledge.ts';
import { type LabelEntry, readLabelEventPages, timeOf } from '../label-events.ts';
import { createReleasePlanForge } from './release-plan.ts';
import { readForgejoRiskDiff } from './risk-diff.ts';

const isCommentPageEntry = (entry: Json): entry is Comment =>
  entry !== null &&
  typeof entry === 'object' &&
  !Array.isArray(entry) &&
  typeof entry.body === 'string' &&
  typeof entry.created_at === 'string' &&
  (entry.id === undefined || Number.isSafeInteger(entry.id)) &&
  (entry.html_url === undefined || typeof entry.html_url === 'string') &&
  (entry.user === undefined ||
    (entry.user !== null &&
      typeof entry.user === 'object' &&
      !Array.isArray(entry.user) &&
      (entry.user.login === undefined || typeof entry.user.login === 'string')));

const decodeCountHeader: Decoder<number> = (header) => {
  if (typeof header !== 'string') return decodeIssue('invalid_type');
  if (!/^[0-9]+$/.test(header)) return decodeIssue('invalid_format');
  const value = Number(header);
  return Number.isSafeInteger(value) ? { ok: true, value } : decodeIssue('invalid_format');
};

type KnowledgeEntry = { path: unknown; content: string; size: unknown };

const decodeKnowledgeEntry: Decoder<KnowledgeEntry> = (entry) => {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return decodeIssue('invalid_type');
  const { path, type, encoding, content, size } = entry as Record<string, unknown>;
  if (type !== 'file') return decodeIssue('unexpected_value', ['type']);
  if (encoding !== 'base64') return decodeIssue('unexpected_value', ['encoding']);
  if (typeof content !== 'string') return decodeIssue('invalid_type', ['content']);
  return { ok: true, value: { path, content, size } };
};

function dependencyRepositoryOf(raw: Json): string | undefined {
  if (raw === null || typeof raw !== 'object') return '';
  if (!('repository' in raw)) return undefined;
  const name = raw.repository?.full_name;
  return typeof name === 'string' && name.trim() !== '' ? name.trim().toLowerCase() : '';
}
export interface ForgejoConfig {
  forgeAccess?: ForgeAccess | null;
  timeoutMs: number;
  dryRun: Config['dryRun'];
  dryRunRepos: Config['dryRunRepos'];
}

// One call to the Forgejo API of a repository, as the Forgejo user whose token ForgeHands holds. Every Forgejo write of ForgeHands passes
// here, so this is where a dry run (DRY_RUN) stops it: the call is logged and answered with a stand-in, never sent. Reads are real.
// An empty repository name calls the API outside any repository (GET /user): only reads use it.
export async function forgejoCall(
  config: ForgejoConfig,
  send: Fetch,
  repository: string,
  method: string,
  path: string,
  body?: unknown,
  dry: DryLog = new DryLog(),
  maxBytes?: number,
  readPaging?: (paging: { total: string | null; next: boolean }) => void,
): Promise<Json> {
  if (isWrite(method) && isDry(config, repository)) {
    dry.record(repository, method, path, body);
    return { id: 0, dry_run: true };
  }
  const { url, token } = config.forgeAccess as ForgeAccess;
  const response = await send(url + '/api/v1' + (repository ? '/repos/' + repository : '') + path, {
    method,
    headers: { authorization: 'token ' + token, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    timeoutMs: config.timeoutMs,
    redirect: 'error',
  }).catch((error) => {
    metrics.apiError('forgejo', null);
    throw error;
  });
  // A missing workflow folder or branch is an ordinary answer of the contents and branches API, not an error worth counting.
  if (!response.ok) {
    if (!(response.status === 404 && (path.startsWith('/contents/') || path.startsWith('/branches/'))))
      metrics.apiError('forgejo', response.status);
    throw new Error(method + ' ' + path + ' -> HTTP ' + response.status);
  }
  readPaging?.({
    total: response.headers.get('x-total-count'),
    next: /rel\s*=\s*(?:"[^"]*\bnext\b|next\b)/i.test(response.headers.get('link') ?? ''),
  });
  if (maxBytes === undefined) return response.json().catch(() => null);
  const bytes = await readCappedBody(response, maxBytes);
  if (bytes === null) throw new Error(method + ' ' + path + ' -> response too large');
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

export function forgejoTransport(config: ForgejoConfig, send: Fetch, dry: DryLog = new DryLog()): Transport {
  return (repository, method, path, body, maxBytes, readPaging) =>
    forgejoCall(config, send, repository, method, path, body, dry, maxBytes, readPaging);
}

// Where Forgejo looks for workflows (modules/actions/workflows.go ListWorkflows): the first of these folders that exists in the tree is the
// one it uses, whether or not it holds workflows. Gitea looks in the last two.
const WORKFLOW_DIRS = ['.forgejo/workflows', '.gitea/workflows', '.github/workflows'];

export const FORGEJO_WIP = /^\s*(?:\[WIP\]|WIP:)\s*/i;

// The page bound of the commit-subject read: 50 commits per page, so a pull request can never drive this past the bound. The read
// throws on exhaustion instead of returning a partial list.
const MAX_COMMIT_SUBJECT_PAGES = 200;

const REVIEW_EVENT: Record<ReviewVerdict, string> = {
  approve: 'APPROVED',
  request_changes: 'REQUEST_CHANGES',
  comment: 'COMMENT',
};

// The API paths an agent calls itself: the same API as ForgeHands uses, with the base in the agent's FORGEJO_URL secret.
export function forgejoAgentApi(repository: string): AgentApi {
  const api = '$FORGEJO_URL/api/v1/repos/' + repository;
  return {
    name: 'Forgejo',
    workflows: '.forgejo/workflows or .github/workflows',
    secrets: 'the FORGEJO_TOKEN and FORGEJO_URL secrets',
    issue: (number) => api + '/issues/' + number,
    issueComments: (number) => api + '/issues/' + number + '/comments',
    pullComments: (number) => api + '/issues/' + number + '/comments',
    pull: (number) => api + '/pulls/' + number,
    pullDiff: (number) => api + '/pulls/' + number + '.diff',
    pullReviews: (number) => api + '/pulls/' + number + '/reviews',
    pulls: () => api + '/pulls?state=all',
    labels: () => api + '/labels',
    issueLabels: (number) => api + '/issues/' + number + '/labels',
    pullLabels: (number) => api + '/issues/' + number + '/labels',
    issueLabel: (number, id) => api + '/issues/' + number + '/labels/' + id,
    pullLabel: (number, id) => api + '/issues/' + number + '/labels/' + id,
    addLabelsBody: '{"labels":[<id>]}',
    addLabelsMethod: 'POST',
    removeLabelMethod: 'DELETE',
    closeBody: '{"state":"closed"}',
    closeMethod: 'PATCH',
    issues: () => api + '/issues',
    issueCreateBody: '{"title":"<title>","body":"<body>","labels":[<label id>]}',
    dependencyAdd: (number) => api + '/issues/' + number + '/dependencies',
    dependencyBody:
      '{"index":<the issue it depends on>,"owner":"' +
      repository.split('/')[0] +
      '","repo":"' +
      repository.split('/').slice(1).join('/') +
      '"}',
  };
}

// One timeline entry: other kinds of entry are skipped, a label entry must carry everything the recovery decides on.
function forgejoLabelEntry(entry: unknown): LabelEntry {
  // Forgejo's timeline answers some entries as null (seen on a live ticket); they are not label changes.
  if (entry === null) return 'skip';
  if (typeof entry !== 'object') return null;
  const item = entry as Json;
  if (item.type !== 'label') return 'skip';
  const label = item.label as Json | null | undefined;
  const actor = item.user as Json | null | undefined;
  const at = timeOf(item.created_at);
  if (typeof item.id !== 'number' || !Number.isSafeInteger(item.id) || typeof label?.name !== 'string' || at === null)
    return null;
  if (item.body !== '1' && item.body !== '') return null;
  if (actor !== null && actor !== undefined && typeof actor.login !== 'string') return null;
  return {
    id: item.id,
    action: item.body === '1' ? 'add' : 'remove',
    label: label.name,
    // Logins compare in lower case, as the agent login does (see agentLogin).
    actor: typeof actor?.login === 'string' ? actor.login.toLowerCase() : null,
    at,
  };
}

// Forgejo's API (v1) and its webhooks. Gitea's is nearly the same; a Gitea variant overrides what differs.
export class ForgejoForge implements Forge {
  readonly kind: ForgeKind = 'forgejo';
  readonly webhookPath: string = '/webhooks/forgejo';
  call: Transport;

  // The milestone calls of the release plan live in release-plan.ts; one instance keeps its in-flight map across calls.
  private readonly releasePlan: ReturnType<typeof createReleasePlanForge>;

  constructor(call: Transport) {
    this.call = call;
    this.releasePlan = createReleasePlanForge(call);
  }

  ensureMilestone(repository: string, version: string): Promise<number> {
    return this.releasePlan.ensureMilestone(repository, version);
  }

  createMilestonedIssue(repository: string, title: string, body: string, milestone: number): Promise<number> {
    return this.releasePlan.createMilestonedIssue(repository, title, body, milestone);
  }

  agent(repository: string): AgentApi {
    return forgejoAgentApi(repository);
  }

  verifyWebhook(secret: string, raw: Buffer, headers: Parameters<Forge['verifyWebhook']>[2]): boolean {
    return verifyForgejoSignature(secret, raw, headers['x-forgejo-signature']);
  }
  eventName(headers: Parameters<Forge['eventName']>[0]): unknown {
    return headers['x-forgejo-event'];
  }
  deliveryId(headers: Parameters<Forge['deliveryId']>[0], raw: Buffer, event: unknown): string {
    return deliveryId(headers, raw, event);
  }
  normalizeEvent(...args: Parameters<Forge['normalizeEvent']>): ReturnType<Forge['normalizeEvent']> {
    return normalizeEvent(...args);
  }

  getPull(repository: string, number: number): Promise<PullRequest> {
    return this.call(repository, 'GET', '/pulls/' + number);
  }
  listPulls(repository: string, { state, limit, sort, page }: ListPullsOptions): Promise<PullRequest[]> {
    return this.call(
      repository,
      'GET',
      '/pulls?state=' + state + (sort ? '&sort=' + sort : '') + '&limit=' + limit + (page ? '&page=' + page : ''),
    );
  }
  pullFiles(repository: string, number: number, limit: number, page?: number): Promise<ChangedFile[]> {
    return this.call(
      repository,
      'GET',
      '/pulls/' + number + '/files?limit=' + limit + (page === undefined ? '' : '&page=' + page),
    );
  }
  compare(repository: string, base: string, head: string): Promise<Compare> {
    return this.call(repository, 'GET', '/compare/' + base + '...' + head);
  }
  riskDiff(repository: string, pullNumber: number, head: string): Promise<RiskDiff> {
    return readForgejoRiskDiff(this.call, repository, pullNumber, head);
  }
  // Forgejo answers 409 when the rebase does not apply.
  async updateBranch(repository: string, number: number): Promise<UpdateBranchResult> {
    try {
      await this.call(repository, 'POST', '/pulls/' + number + '/update?style=rebase');
    } catch (error) {
      if (/HTTP 409\b/.test(error.message)) return 'conflict';
      throw error;
    }
    return 'updated';
  }
  // A 404 means the branch is gone already, which is the state the caller wants; any other failure throws.
  async removeBranch(repository: string, branch: string): Promise<'deleted' | 'gone'> {
    try {
      await this.call(repository, 'DELETE', '/branches/' + encodeURIComponent(branch));
      return 'deleted';
    } catch (error) {
      if (/HTTP 404\b/.test(error.message)) return 'gone';
      throw error;
    }
  }
  // A mirror pushes only on a commit or its interval, so a deleted branch stays on the mirror until this runs (checked on the live instance).
  async syncMirrors(repository: string): Promise<void> {
    await this.call(repository, 'POST', '/push_mirrors-sync');
  }
  async mergePull(repository: string, number: number, { method, headSha, deleteBranch }: MergeOptions): Promise<void> {
    await this.call(repository, 'POST', '/pulls/' + number + '/merge', {
      Do: method,
      head_commit_id: headSha,
      delete_branch_after_merge: deleteBranch,
    });
  }
  isWip(title: string): boolean {
    return FORGEJO_WIP.test(title);
  }
  stripWip(title: string): string {
    return title.replace(FORGEJO_WIP, '');
  }
  async closePull(repository: string, number: number): Promise<void> {
    await this.call(repository, 'PATCH', '/pulls/' + number, { state: 'closed' });
  }
  async setPullTitle(repository: string, number: number, title: string): Promise<void> {
    await this.call(repository, 'PATCH', '/pulls/' + number, { title });
  }
  // The commit subjects of a pull request (release pre-flight evidence). The list must be complete or throw: a short page ends the read
  // only when the forge's total says so, and a next-page marker there means the pages and the total contradict each other.
  async pullCommitSubjects(repository: string, number: number): Promise<string[]> {
    const subjects: string[] = [];
    const seen = new Set<string>();
    let total: number | null = null;
    for (let page = 1; page <= MAX_COMMIT_SUBJECT_PAGES; page++) {
      const read = await this.pagedRead(repository, '/pulls/' + number + '/commits?page=' + page + '&limit=50');
      const rows = read.body;
      if (!Array.isArray(rows)) throw new Error('GET /pulls/' + number + '/commits: not a list of commits');
      let pageTotal: number | null = null;
      if (read.total !== null) {
        const decoded = decodeCountHeader(read.total);
        if (!decoded.ok) throw new Error('GET /pulls/' + number + '/commits: a malformed total count');
        pageTotal = decoded.value;
      }
      if (pageTotal !== null && total !== null && total !== pageTotal)
        throw new Error('GET /pulls/' + number + '/commits: the total count changed mid-read');
      if (pageTotal !== null) total = pageTotal;
      if (read.next && total !== null && subjects.length + rows.length >= total)
        throw new Error('GET /pulls/' + number + '/commits: the next-page link contradicts the total count');
      for (const row of rows) {
        if (row === null || typeof row !== 'object' || Array.isArray(row) || typeof row.id !== 'string')
          throw new Error('GET /pulls/' + number + '/commits: a commit row carries no id');
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(row.id))
          throw new Error('GET /pulls/' + number + '/commits: a commit row has a malformed id');
        if (seen.has(row.id)) throw new Error('GET /pulls/' + number + '/commits: a commit id repeats');
        seen.add(row.id);
        const commit = row.commit;
        if (commit === null || typeof commit !== 'object' || Array.isArray(commit) || typeof commit.message !== 'string')
          throw new Error('GET /pulls/' + number + '/commits: a commit row has no message');
        // The subject is the first line as the forge wrote it (LF or CRLF ending); it is never trimmed or interpreted.
        subjects.push(commit.message.split(/\r?\n/, 1)[0]);
      }
      if (total !== null) {
        if (subjects.length > total) throw new Error('GET /pulls/' + number + '/commits: more commits than the total');
        if (subjects.length === total) return subjects;
      }
      // An empty page that promises more is a forged or broken list, never a terminal one.
      if (rows.length === 0 && read.next)
        throw new Error('GET /pulls/' + number + '/commits: an empty page still promises more');
      // Without a total an empty page is the terminal one; a page below the limit without a next marker ends the read too.
      if (total === null && rows.length === 0) return subjects;
      if (total === null && rows.length < 50 && !read.next) return subjects;
    }
    throw new Error('GET /pulls/' + number + '/commits: the pages ran out before the list was complete');
  }
  listReviews(repository: string, number: number): Promise<Review[]> {
    return this.call(repository, 'GET', '/pulls/' + number + '/reviews');
  }
  listReviewComments(repository: string, number: number, reviewId: Review['id']): Promise<Comment[]> {
    return this.call(repository, 'GET', '/pulls/' + number + '/reviews/' + reviewId + '/comments');
  }
  async submitReview(
    repository: string,
    number: number,
    verdict: ReviewVerdict,
    body: string,
    commitSha?: string,
  ): Promise<void> {
    await this.call(repository, 'POST', '/pulls/' + number + '/reviews', {
      event: REVIEW_EVENT[verdict],
      body,
      ...(commitSha ? { commit_id: commitSha } : {}),
    });
  }

  commitStatus(repository: string, sha: string): Promise<CommitStatus> {
    return this.call(repository, 'GET', '/commits/' + encodeURIComponent(sha) + '/status');
  }
  async riskCommitStatus(repository: string, sha: string): Promise<CommitStatus | null> {
    let count: number | null = null;
    const status = await this.call(
      repository,
      'GET',
      '/commits/' + encodeURIComponent(sha) + '/status?page=1&limit=1000',
      undefined,
      5 * 1024 * 1024,
      (paging) => {
        const decoded = decodeCountHeader(paging.total);
        if (decoded.ok) count = decoded.value;
      },
    );
    // Forgejo's JSON total_count counts this page; only the header counts all contexts.
    return count !== null && status?.total_count === count ? status : null;
  }
  async commitTime(repository: string, sha: string): Promise<string | null> {
    const commit = await this.call(repository, 'GET', '/git/commits/' + encodeURIComponent(sha));
    return commit?.created || commit?.commit?.committer?.date || null;
  }
  // A rerun of a finished run (POST .../actions/runs/{id}/rerun answers 204).
  async rerunRun(repository: string, runId: number | string): Promise<void> {
    await this.call(repository, 'POST', '/actions/runs/' + encodeURIComponent(String(runId)) + '/rerun');
  }
  async runStatus(repository: string, runId: number | string): Promise<string | null> {
    const run = await this.call(repository, 'GET', '/actions/runs/' + encodeURIComponent(String(runId)));
    return typeof run?.status === 'string' ? run.status : null;
  }
  // Forgejo's git commit lists its parents as objects with a sha; the first is the commit the merge was made on.
  async commitParents(repository: string, sha: string): Promise<string[]> {
    const commit = await this.call(repository, 'GET', '/git/commits/' + encodeURIComponent(sha));
    if (!Array.isArray(commit?.parents)) throw new Error('GET /git/commits/' + sha + ' did not name its parents');
    return commit.parents.map((parent: Json) => String(parent?.sha || '')).filter(Boolean);
  }
  // A 404 means the folder is absent. Any other failure, or an answer that is no folder listing, throws: "unknown" must never read as "no CI".
  async hasWorkflows(repository: string, sha: string): Promise<boolean> {
    for (const dir of WORKFLOW_DIRS) {
      let listing: Json;
      try {
        listing = await this.call(repository, 'GET', '/contents/' + dir + '?ref=' + encodeURIComponent(sha));
      } catch (error) {
        if (/HTTP 404\b/.test(error.message)) continue;
        throw error;
      }
      if (!Array.isArray(listing)) throw new Error('GET /contents/' + dir + ' did not answer with a folder listing');
      return listing.some((entry: Json) => entry?.type === 'file' && /\.ya?ml$/i.test(String(entry.name || '')));
    }
    return false;
  }
  // A missing path is a 404 of the contents API; any other failure throws, so that the caller can tell "no" from "cannot say".
  async fileExists(repository: string, path: string, ref?: string): Promise<boolean> {
    const query = ref ? '?ref=' + encodeURIComponent(ref) : '';
    try {
      await this.call(repository, 'GET', '/contents/' + path.split('/').map(encodeURIComponent).join('/') + query);
      return true;
    } catch (error) {
      if (/HTTP 404\b/.test(error.message)) return false;
      throw error;
    }
  }

  async branchTip(repository: string, branch: string): Promise<string | null> {
    const head = await this.call(repository, 'GET', '/branches/' + encodeURIComponent(branch));
    return head?.commit?.id || null;
  }

  getIssue(repository: string, number: number): Promise<Issue> {
    return this.call(repository, 'GET', '/issues/' + number);
  }
  listIssues(
    repository: string,
    { state, limit, page }: Parameters<NonNullable<Forge['listIssues']>>[1],
  ): Promise<Issue[]> {
    return this.call(repository, 'GET', '/issues?state=' + state + '&type=issues&limit=' + limit + '&page=' + page);
  }
  // The user of the token, read once. A failed read is not remembered, so the next check asks again.
  private login: string | null = null;
  async agentLogin(): Promise<string | null> {
    if (this.login) return this.login;
    const user = await this.call('', 'GET', '/user');
    this.login = String(user?.login || '').toLowerCase() || null;
    return this.login;
  }
  async updateIssueBody(repository: string, number: number, body: string): Promise<void> {
    await this.call(repository, 'PATCH', '/issues/' + number, { body });
  }
  async closeIssue(repository: string, number: number): Promise<void> {
    await this.call(repository, 'PATCH', '/issues/' + number, { state: 'closed' });
  }
  async reopenIssue(repository: string, number: number): Promise<void> {
    await this.call(repository, 'PATCH', '/issues/' + number, { state: 'open' });
  }
  async dependencies(
    repository: string,
    number: number,
    pagination?: { page: number; limit: number },
  ): Promise<Issue[]> {
    const path = '/issues/' + number + '/dependencies';
    const query = pagination
      ? '?' + new URLSearchParams({ page: String(pagination.page), limit: String(pagination.limit) })
      : '';
    const list = await this.call(repository, 'GET', path + query);
    if (!Array.isArray(list)) throw new Error('GET /issues/' + number + '/dependencies did not answer with a list');
    return list.map((raw: Json) => {
      const dependencyRepository = dependencyRepositoryOf(raw);
      return dependencyRepository === undefined ? { ...raw } : { ...raw, dependencyRepository };
    });
  }
  async blocks(repository: string, number: number): Promise<Issue[]> {
    const list = await this.call(repository, 'GET', '/issues/' + number + '/blocks');
    if (!Array.isArray(list)) return list;
    return list.map((raw: Json) => {
      const dependencyRepository = dependencyRepositoryOf(raw);
      return dependencyRepository === undefined ? raw : { ...raw, dependencyRepository };
    });
  }
  async addDependency(repository: string, number: number, dependsOn: number): Promise<void> {
    const cut = repository.indexOf('/');
    await this.call(repository, 'POST', '/issues/' + number + '/dependencies', {
      index: dependsOn,
      owner: repository.slice(0, cut),
      repo: repository.slice(cut + 1),
    });
  }
  // Forgejo answers every issue for a label the repository does not have, so the answer is filtered here: open, no pull request, carrying the label.
  async issuesWithLabel(repository: string, label: string, limit: number): Promise<Issue[]> {
    const issues: Json[] = await this.call(
      repository,
      'GET',
      '/issues?state=open&type=issues&labels=' + encodeURIComponent(label) + '&limit=' + limit,
    );
    return (Array.isArray(issues) ? issues : []).filter(
      (issue) =>
        issue &&
        issue.state === 'open' &&
        !issue.pull_request &&
        Array.isArray(issue.labels) &&
        issue.labels.some((entry: Json) => entry?.name === label),
    );
  }

  listComments(repository: string, number: number, limit: number, on?: Subject, page?: number): Promise<Comment[]> {
    return this.call(
      repository,
      'GET',
      '/issues/' + number + '/comments?limit=' + limit + (page === undefined ? '' : '&page=' + page),
    );
  }
  listIssueCommentPage(
    repository: string,
    number: number,
    limit: number,
    page: number,
  ): Promise<{ comments: Comment[]; hasMore: boolean }> {
    return this.commentPage(repository, number, limit, page, 'listIssueCommentPage');
  }
  // Forgejo numbers issues and pull requests together, so a discussion read as either kind hits the same endpoint.
  listDiscussionPage(
    repository: string,
    number: number,
    _on: Subject,
    limit: number,
    page: number,
  ): Promise<{ comments: Comment[]; hasMore: boolean }> {
    return this.commentPage(repository, number, limit, page, 'listDiscussionPage');
  }
  private async commentPage(
    repository: string,
    number: number,
    limit: number,
    page: number,
    label: string,
  ): Promise<{ comments: Comment[]; hasMore: boolean }> {
    if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(page) || page <= 0)
      throw new Error(label + ': limit and page must be positive safe integers');
    const size = Math.min(limit, 50);
    // Forgejo's issue comments endpoint ignores limit and page and answers with the whole ordered list (checked on Forgejo 17.0.2), so the
    // page is cut here: one read, a bounded page, and pages that never overlap.
    const result = await this.call(repository, 'GET', '/issues/' + number + '/comments');
    if (!Array.isArray(result)) throw new Error('GET /issues/' + number + '/comments did not answer with a list');
    // Never advance the inbox scan beyond a malformed comment: it could be the question or its answer.
    if (!result.every(isCommentPageEntry))
      throw new Error('GET /issues/' + number + '/comments returned a malformed comment');
    const start = (page - 1) * size;
    return { comments: result.slice(start, start + size), hasMore: result.length > start + size };
  }
  async addComment(repository: string, number: number, body: string): Promise<void> {
    await this.call(repository, 'POST', '/issues/' + number + '/comments', { body });
  }
  async findOrCreateLabel(repository: string, name: string, color: string): Promise<Label> {
    const known = await this.call(repository, 'GET', '/labels?limit=100');
    return (
      (known || []).find((entry: Json) => entry.name === name) ||
      (await this.call(repository, 'POST', '/labels', { name, color }))
    );
  }
  // The page is capped in bytes: a larger answer is not a label list the core can rely on.
  labelInventoryPage(repository: string, page: number, limit: number): Promise<Json> {
    return this.call(repository, 'GET', '/labels?limit=' + limit + '&page=' + page, undefined, 256000);
  }
  labelsOf(repository: string, number: number): Promise<Label[]> {
    return this.call(repository, 'GET', '/issues/' + number + '/labels');
  }
  async addLabels(repository: string, number: number, labels: Label[]): Promise<void> {
    await this.call(repository, 'POST', '/issues/' + number + '/labels', { labels: labels.map((label) => label.id) });
  }
  async removeLabel(repository: string, number: number, label: Label): Promise<void> {
    await this.call(repository, 'DELETE', '/issues/' + number + '/labels/' + label.id);
  }
  // The timeline holds every label change as a `label` entry. Its body is "1" when the label was added and empty when it was removed;
  // any other body is malformed, and so is a label entry without a label name, an actor or a time.
  labelEvents(repository: string, number: number): Promise<LabelEvent[] | null> {
    return readLabelEventPages(
      (page) =>
        this.call(repository, 'GET', '/issues/' + number + '/timeline?limit=50&page=' + page, undefined, 1024 * 1024),
      50,
      forgejoLabelEntry,
    );
  }

  // The repository's full name and default branch, which the release and branch checks read.
  async getRepository(repository: string): Promise<{ full_name?: string; default_branch: string }> {
    const info = await this.call(repository, 'GET', '');
    if (typeof info?.default_branch !== 'string') throw new Error('invalid repository default branch');
    return {
      default_branch: info.default_branch,
      full_name: typeof info.full_name === 'string' ? info.full_name : undefined,
    };
  }
  async dispatchReleaseProposal(repository: string, branch: string, trigger: ReleaseProposalTrigger): Promise<void> {
    await this.call(repository, 'POST', '/actions/workflows/rc-proposal.yaml/dispatches', {
      ref: branch,
      inputs: {
        issue: String(trigger.issue),
        comment_id: String(trigger.commentId),
        requested_by: trigger.author,
        requested_at: new Date(trigger.createdAt).toISOString(),
      },
    });
  }
  createIssue(repository: string, title: string, body: string): Promise<Issue> {
    return this.call(repository, 'POST', '/issues', { title, body });
  }
  // Pages of 50 until an empty one: a server may cap the page size below the limit asked for, so a short page does not end the list.
  async listTags(repository: string): Promise<string[]> {
    const names: string[] = [];
    for (let page = 1; ; page++) {
      const list: Json = await this.call(repository, 'GET', '/tags?limit=50&page=' + page);
      const entries = Array.isArray(list) ? list : [];
      if (entries.length === 0) return names;
      for (const entry of entries) names.push(String(entry?.name));
    }
  }
  // A missing file is an ordinary answer of the contents API (the 404 is not counted as an error). Something that exists but is not a
  // regular file (a symlink, a submodule, a folder) throws: read as "missing" it would be restored as a deletion, or left unexplained.
  // A file without content throws too: written back as "" it would destroy the file.
  async readFile(repository: string, path: string, ref: string): Promise<FileAt | null> {
    let entry: Json;
    try {
      entry = await this.call(repository, 'GET', '/contents/' + encodePath(path) + '?ref=' + encodeURIComponent(ref));
    } catch (error) {
      if (/HTTP 404\b/.test(error.message)) return null;
      throw error;
    }
    if (!entry) return null;
    if (entry.type !== 'file')
      throw new Error(
        'GET /contents/' + path + ' at ' + ref.slice(0, 8) + ': not a regular file (' + String(entry.type) + ')',
      );
    if (typeof entry.content !== 'string' || typeof entry.sha !== 'string')
      throw new Error('GET /contents/' + path + ': no content in the answer');
    return { sha: entry.sha, content: entry.content };
  }
  // Knowledge reads are best-effort and must not weaken release/revert readFile's fail-loud safety contract.
  async readKnowledgeFile(repository: string, path: string, commit: string, maxBytes: number): Promise<string | null> {
    if (!isKnowledgeRequest(path, commit, maxBytes)) return null;
    try {
      const entry = await this.call(
        repository,
        'GET',
        '/contents/' + encodePath(path) + '?ref=' + encodeURIComponent(commit),
        undefined,
        knowledgeResponseCap(maxBytes),
      );
      const decoded = decodeKnowledgeEntry(entry);
      if (!decoded.ok) return null;
      const { path: responsePath, size, content } = decoded.value;
      if (responsePath !== path || (typeof size === 'number' && size > maxBytes)) return null;
      const bytes = decodeBase64(content);
      return bytes === null ? null : decodeKnowledgeText(bytes, maxBytes);
    } catch {
      return null;
    }
  }
  // Create (POST) when there is no blob id, update (PUT) when there is one. The answer names the commit the write made.
  async writeFile(
    repository: string,
    path: string,
    { message, branch, content, sha, newBranch }: FileWrite,
  ): Promise<string | null> {
    const body = {
      content,
      message,
      branch,
      ...(sha ? { sha } : {}),
      ...(newBranch ? { new_branch: newBranch } : {}),
    };
    return commitIdOf(await this.call(repository, sha ? 'PUT' : 'POST', '/contents/' + encodePath(path), body));
  }
  // The hotfix flow reads runs and releases and opens its forward-port drafts through these (see src/release/hotfix/).
  async actionRun(repository: string, runId: string): Promise<Json | null> {
    try {
      return await this.call(repository, 'GET', '/actions/runs/' + encodeURIComponent(runId), undefined, 256 * 1024);
    } catch {
      return null;
    }
  }
  async actionRunJobs(repository: string, runId: string): Promise<Json | null> {
    try {
      return await this.call(
        repository,
        'GET',
        '/actions/runs/' + encodeURIComponent(runId) + '/jobs',
        undefined,
        256 * 1024,
      );
    } catch {
      return null;
    }
  }
  // The hotfix stage starts its workflow through this and decides what the answer proves. Through the transport, so DRY_RUN stops it.
  async dispatchWorkflow(repository: string, workflow: string, ref: string, inputs: Json): Promise<Json | null> {
    return this.call(repository, 'POST', '/actions/workflows/' + encodeURIComponent(workflow) + '/dispatches', {
      ref,
      inputs,
      return_run_info: true,
    });
  }
  // The hotfix mirror check reads these lists and verifies them itself: the total and the next-page link travel back with the body.
  private async pagedRead(repository: string, path: string): Promise<PagedRead> {
    let paging: { total: string | null; next: boolean } = { total: null, next: false };
    const body = await this.call(repository, 'GET', path, undefined, 512 * 1024, (read) => {
      paging = read;
    });
    return { body, total: paging.total, next: paging.next };
  }
  commitStatusPage(repository: string, sha: string, page: number, limit: number): Promise<PagedRead> {
    return this.pagedRead(
      repository,
      '/commits/' + encodeURIComponent(sha) + '/status?page=' + page + '&limit=' + limit,
    );
  }
  actionRunsOf(
    repository: string,
    { ref, headSha, workflowId, limit }: { ref: string; headSha: string; workflowId: string; limit: number },
  ): Promise<PagedRead> {
    const query = new URLSearchParams({
      event: 'push',
      ref,
      head_sha: headSha,
      workflow_id: workflowId,
      page: '1',
      limit: String(limit),
    });
    return this.pagedRead(repository, '/actions/runs?' + query.toString());
  }
  actionRunJobList(repository: string, runId: string): Promise<PagedRead> {
    return this.pagedRead(repository, '/actions/runs/' + encodeURIComponent(runId) + '/jobs');
  }
  // The reviewer's deploy key; the caller checks that it is read-only and matches the configured fingerprint.
  async deployKey(repository: string, keyId: number): Promise<Json | null> {
    try {
      return await this.call(repository, 'GET', '/keys/' + keyId, undefined, 64 * 1024);
    } catch {
      return null;
    }
  }
  async releaseByTag(repository: string, tag: string): Promise<Json | null> {
    try {
      return await this.call(repository, 'GET', '/releases/tags/' + encodeURIComponent(tag), undefined, 256 * 1024);
    } catch (error) {
      if (error instanceof Error && /HTTP 404\b/.test(error.message)) return null;
      throw error;
    }
  }
  async pullsByHead(repository: string, head: string): Promise<Json[]> {
    const pageSize = 50;
    const query = new URLSearchParams({ state: 'all', head, page: '1', limit: String(pageSize) });
    let paging: { total: string | null; next: boolean } = { total: null, next: true };
    const data = await this.call(repository, 'GET', '/pulls?' + query, undefined, 256 * 1024, (seen) => {
      paging = seen;
    });
    // Only a list that says it is complete counts: fewer rows than a page, no next page, and the forge's total equal to the rows.
    const { total, next } = paging;
    if (
      !Array.isArray(data) ||
      data.length >= pageSize ||
      next ||
      total === null ||
      !/^\d+$/.test(total) ||
      Number(total) !== data.length
    )
      throw new Error('pulls by head are not complete');
    return data;
  }
  async createPull(
    repository: string,
    input: { head: string; base: string; title: string; body: string },
  ): Promise<void> {
    await this.call(repository, 'POST', '/pulls', input);
  }
  async tagCommit(repository: string, tag: string): Promise<string | null> {
    let answer: Json;
    try {
      answer = await this.call(repository, 'GET', '/tags/' + encodeURIComponent(tag));
    } catch (error) {
      if (/HTTP 404\b/.test(error.message)) return null;
      throw error;
    }
    const sha = (answer as { commit?: { sha?: unknown } } | null)?.commit?.sha;
    return typeof sha === 'string' ? sha : null;
  }
  async createTag(repository: string, tag: string, commitSha: string): Promise<void> {
    await this.call(repository, 'POST', '/tags', { tag_name: tag, target: commitSha, message: '' });
  }
  async createRelease(
    repository: string,
    input: { tag: string; commitSha: string; name: string; body: string; prerelease: boolean },
  ): Promise<void> {
    await this.call(repository, 'POST', '/releases', {
      tag_name: input.tag,
      target_commitish: input.commitSha,
      name: input.name,
      body: input.body,
      draft: false,
      prerelease: input.prerelease,
    });
  }
  async deleteFile(repository: string, path: string, { message, branch, sha }: FileDelete): Promise<string | null> {
    return commitIdOf(await this.call(repository, 'DELETE', '/contents/' + encodePath(path), { message, branch, sha }));
  }
}

// Each segment of a repository path is encoded, the slashes between them are kept.
function encodePath(path: string): string {
  return path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

// The commit a contents write answers with (`commit.sha`); null when the answer names none.
function commitIdOf(answer: Json): string | null {
  const sha = (answer as { commit?: { sha?: unknown } } | null)?.commit?.sha;
  return typeof sha === 'string' && sha ? sha : null;
}
