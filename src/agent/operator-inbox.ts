import type { Comment, Forge, Issue } from '../types/forge.ts';
import { isOperatorQuestionLine } from '../utils/markers.ts';

function hasQuestionMarker(body: string): boolean {
  let fence: { char: string; width: number } | undefined;
  for (const raw of body.split(/\r?\n/)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence.char && delimiter[1].length >= fence.width && !delimiter[2].trim()) {
        fence = undefined;
      }
    } else if (delimiter && (delimiter[1][0] !== '`' || !delimiter[2].includes('`'))) {
      fence = { char: delimiter[1][0], width: delimiter[1].length };
    } else if (isOperatorQuestionLine(raw)) {
      return true;
    }
  }
  return false;
}

type Point = { at: number; id?: number };

function strictlyAfter(a: Point, b: Point): boolean {
  return a.at > b.at || (a.at === b.at && a.id !== undefined && b.id !== undefined && a.id > b.id);
}

const normalizeLogin = (value: string | undefined) => value?.trim().toLowerCase() || undefined;

// Keep ordering evidence across pages, without retaining untrusted comment bodies.
function questionHistory(humanLogin: string | undefined, verifiedAgentLogins: Iterable<string>) {
  const human = normalizeLogin(humanLogin);
  const agents = new Set([...verifiedAgentLogins].map(normalizeLogin).filter((login) => login && login !== human));
  let latestReply: Point | undefined;
  let questions: Point[] = [];
  return {
    add(comments: readonly Comment[]) {
      if (!human || !agents.size) return;
      for (const comment of comments) {
        const login = normalizeLogin(comment?.user?.login);
        if (!login || (login !== human && !agents.has(login)) || typeof comment.created_at !== 'string') continue;
        const at = Date.parse(comment.created_at);
        if (!Number.isFinite(at)) continue;
        const id =
          typeof comment.id === 'number' && Number.isSafeInteger(comment.id) && comment.id > 0 ? comment.id : undefined;
        const point = { at, id };
        if (login === human) {
          if (
            !latestReply ||
            strictlyAfter(point, latestReply) ||
            (point.at === latestReply.at && latestReply.id === undefined && point.id !== undefined)
          ) {
            latestReply = point;
            questions = questions.filter((question) => !strictlyAfter(point, question));
          }
        } else if (
          typeof comment.body === 'string' &&
          hasQuestionMarker(comment.body) &&
          (!latestReply || !strictlyAfter(latestReply, point))
        ) {
          questions.push(point);
        }
      }
    },
    since() {
      let since: number | undefined;
      for (const question of questions) if (since === undefined || question.at < since) since = question.at;
      return since;
    },
  };
}

export function oldestUnansweredOperatorQuestion(
  comments: readonly Comment[],
  humanLogin: string | undefined,
  verifiedAgentLogins: Iterable<string>,
): number | undefined {
  const history = questionHistory(humanLogin, verifiedAgentLogins);
  history.add(comments);
  return history.since();
}

export interface OperatorInboxEntry {
  repository: string;
  issue: number;
  pr: null;
  since: number;
  reason: 'operator_question' | 'operator_prerequisite';
  title: string;
}

type RepoScan = {
  page: number;
  pending: Issue[];
  seen: Set<number>;
  finalPage: boolean;
  absent?: number[];
  commentPage: number;
  identityKey?: string;
  history?: ReturnType<typeof questionHistory>;
};
type TicketRows = { question?: OperatorInboxEntry; prerequisite?: OperatorInboxEntry };
type Reads = Pick<Forge, 'listIssues' | 'listIssueCommentPage' | 'getIssue'>;

const emptyScan = (): RepoScan => ({ page: 1, pending: [], seen: new Set(), finalPage: false, commentPage: 1 });
const PAGE_SIZE = 25;

// Each pass makes bounded read-only requests. Publish per issue only after all of its comment pages succeed.
export class OperatorInbox {
  private scans = new Map<string, RepoScan>();
  private rows = new Map<string, Map<number, TicketRows>>();
  private repoCursor = 0;
  private completedInventory = new Set<string>();
  private running = false;

  private readonly options: {
    forge: Reads;
    allowedRepos: readonly string[];
    humanLogin?: string;
    operatorLabel: string;
    now: () => number;
    logReadFailure?: () => void;
  };

  constructor(options: OperatorInbox['options']) {
    this.options = options;
  }

  initialSnapshotReady(): boolean {
    return this.options.allowedRepos.every((repo) => this.completedInventory.has(repo.toLowerCase()));
  }

  snapshot(): OperatorInboxEntry[] {
    return [...this.rows.values()]
      .flatMap((tickets) =>
        [...tickets.values()].flatMap((row) =>
          [row.question, row.prerequisite].flatMap((entry) => (entry ? [{ ...entry }] : [])),
        ),
      )
      .sort(
        (a, b) =>
          a.since - b.since ||
          a.repository.localeCompare(b.repository) ||
          a.issue - b.issue ||
          a.reason.localeCompare(b.reason),
      );
  }

  async refresh(verifiedAgentLogins: Iterable<string> | undefined, budget = 8): Promise<void> {
    const { forge } = this.options;
    if (this.running || !forge.listIssues || !Number.isSafeInteger(budget) || budget <= 0) return;
    const repos = [...new Set(this.options.allowedRepos.map((repo) => repo.toLowerCase()))];
    if (!repos.length) return;
    this.running = true;
    try {
      const completed = new Set<string>();
      const agents =
        verifiedAgentLogins === undefined
          ? undefined
          : [
              ...new Set(
                [...verifiedAgentLogins]
                  .map(normalizeLogin)
                  .filter(
                    (login): login is string =>
                      login !== undefined && login !== normalizeLogin(this.options.humanLogin),
                  ),
              ),
            ].sort();
      const identityKey = agents?.join('\0');
      for (let reads = 0; reads < budget && completed.size < repos.length; ) {
        const repo = repos[this.repoCursor % repos.length];
        this.repoCursor = (this.repoCursor + 1) % repos.length;
        if (completed.has(repo)) continue;
        let scan = this.scans.get(repo);
        if (!scan) this.scans.set(repo, (scan = emptyScan()));
        if (scan.identityKey !== identityKey) {
          scan.identityKey = identityKey;
          scan.commentPage = 1;
          scan.history = undefined;
        }
        let rows = this.rows.get(repo);
        if (!rows) this.rows.set(repo, (rows = new Map()));
        try {
          const issue = scan.pending[0];
          if (issue) {
            const previous = rows.get(issue.number) ?? {};
            const makeRow = (since: number, reason: OperatorInboxEntry['reason']): OperatorInboxEntry => ({
              repository: repo,
              issue: issue.number,
              pr: null,
              since,
              reason,
              title: issue.title ?? '',
            });
            if (Array.isArray(issue.labels)) {
              const created = Date.parse(issue.created_at ?? '');
              previous.prerequisite = issue.labels.some((label) => label?.name === this.options.operatorLabel)
                ? makeRow(
                    Number.isFinite(created) ? created : (previous.prerequisite?.since ?? this.options.now()),
                    'operator_prerequisite',
                  )
                : undefined;
            }
            rows.set(issue.number, previous);
            if (agents?.length && this.options.humanLogin && forge.listIssueCommentPage) {
              if (issue.comments !== 0) {
                reads++;
                const response = await forge.listIssueCommentPage(repo, issue.number, PAGE_SIZE, scan.commentPage);
                if (
                  !Array.isArray(response.comments) ||
                  typeof response.hasMore !== 'boolean' ||
                  (response.hasMore && response.comments.length === 0)
                )
                  throw new Error('incomplete issue comment page');
                scan.history ??= questionHistory(this.options.humanLogin, agents);
                scan.history.add(response.comments);
                if (response.hasMore) {
                  scan.commentPage++;
                  continue;
                }
              }
              const since = scan.history?.since();
              previous.question = since === undefined ? undefined : makeRow(since, 'operator_question');
            }
            if (!previous.question && !previous.prerequisite) rows.delete(issue.number);
            scan.pending.shift();
            scan.commentPage = 1;
            scan.history = undefined;
          } else if (!scan.finalPage) {
            reads++;
            const page = await forge.listIssues(repo, { state: 'open', limit: PAGE_SIZE, page: scan.page });
            if (!Array.isArray(page)) throw new Error('incomplete issue inventory page');
            for (const row of page) {
              if (
                !row ||
                row.state !== 'open' ||
                row.pull_request ||
                !Number.isSafeInteger(row.number) ||
                row.number <= 0 ||
                scan.seen.has(row.number)
              )
                continue;
              scan.seen.add(row.number);
              scan.pending.push(row);
            }
            scan.page++;
            scan.finalPage = page.length < PAGE_SIZE;
          } else {
            // Moving pagination can hide an open issue; confirm the state directly before clearing a proven row.
            scan.absent ??= [...rows.keys()].filter((number) => !scan.seen.has(number));
            const candidate = scan.absent[0];
            if (candidate === undefined) {
              this.scans.delete(repo);
              this.completedInventory.add(repo);
              completed.add(repo);
              continue;
            }
            reads++;
            const current = await forge.getIssue(repo, candidate);
            if (current?.number === candidate && current.state === 'closed') rows.delete(candidate);
            scan.absent.shift();
          }
        } catch {
          this.options.logReadFailure?.();
          // Retry this cursor next time and leave other repositories free to make progress.
          completed.add(repo);
        }
      }
    } finally {
      this.running = false;
    }
  }
}
