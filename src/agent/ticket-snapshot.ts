import type { Forge } from '../forge/index.ts';
import { redact } from '../utils/redact.ts';

export type TicketSnapshotSource = Pick<Forge, 'getIssue' | 'listIssueCommentPage'>;

const PAGE_SIZE = 50;
const PAGE_LIMIT = 10;
const MAX_COMMENT_BYTES = 8_192;
const MAX_COMMENTS_BYTES = 1024 * 1024;

function limited(value: string, limit: number) {
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    bytes += Buffer.byteLength(char);
    if (bytes > limit) return { text: value.slice(0, end), truncated: true };
    end += char.length;
  }
  return { text: value, truncated: false };
}

function ticketUrl(value: string | null | undefined, secrets: string[]) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return redact(url.href, secrets);
  } catch {
    return null;
  }
}

export async function collectTicketSnapshot(
  source: TicketSnapshotSource,
  repo: string,
  issueNumber: number,
  now: number,
  secrets: string[],
) {
  const issue = await source.getIssue(repo, issueNumber);
  if (!issue || issue.number !== issueNumber || issue.pull_request) return;
  const body = limited(redact(typeof issue.body === 'string' ? issue.body : '', secrets), 32_768);
  const title = limited(redact(typeof issue.title === 'string' ? issue.title : '', secrets), 1_024);
  const reasons = new Set<string>();
  if (title.truncated || body.truncated) reasons.add('ticket_text_limit');
  const comments = [];
  const seen = new Set<number>();
  let total = 0;
  if (!source.listIssueCommentPage) reasons.add('pagination_unavailable');
  else {
    pages: for (let page = 1; page <= PAGE_LIMIT; page++) {
      let result;
      try {
        result = await source.listIssueCommentPage(repo, issueNumber, PAGE_SIZE, page);
      } catch {
        reasons.add('comment_read_failed');
        break;
      }
      if (!Array.isArray(result?.comments) || typeof result.hasMore !== 'boolean') {
        reasons.add('invalid_comment_page');
        break;
      }
      for (const comment of result.comments) {
        const { id } = comment ?? {};
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || typeof comment?.body !== 'string') {
          reasons.add('invalid_comment');
          continue;
        }
        if (seen.has(id)) {
          reasons.add('duplicate_comment');
          continue;
        }
        seen.add(id);
        const text = limited(redact(comment.body, secrets), MAX_COMMENT_BYTES);
        if (text.truncated) reasons.add('comment_text_limit');
        const record = {
          id,
          author: limited(redact(typeof comment.user?.login === 'string' ? comment.user.login : '', secrets), 255).text,
          created_at:
            typeof comment.created_at === 'string' && Number.isFinite(Date.parse(comment.created_at))
              ? new Date(comment.created_at).toISOString()
              : null,
          body: text.text,
        };
        total += Buffer.byteLength(JSON.stringify(record)) + 1;
        if (total > MAX_COMMENTS_BYTES || comments.length >= PAGE_SIZE * PAGE_LIMIT) {
          reasons.add('comment_limit');
          break pages;
        }
        comments.push(record);
      }
      if (!result.hasMore) break;
      if (page === PAGE_LIMIT) reasons.add('page_limit');
    }
  }
  // An issue can change while its comments are fetched. Do not equate a mismatched reported count with a complete snapshot.
  if (Number.isSafeInteger(issue.comments) && issue.comments !== comments.length) reasons.add('comment_count_mismatch');
  return {
    version: 1,
    captured_at: new Date(now).toISOString(),
    repository: repo,
    issue: issueNumber,
    source_url: ticketUrl(issue.html_url, secrets),
    complete: reasons.size === 0,
    partial_reasons: [...reasons],
    title: title.text,
    body: body.text,
    comments,
  };
}
