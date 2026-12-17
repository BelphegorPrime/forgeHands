import type { Fetch } from '../../types.ts';
import { decodeRecord } from '../../utils/decoder.ts';
import { forgejoTransport } from './index.ts';

const row = (value: unknown) => {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : null;
};
const limit = 512 * 1024;

/** The protected release workflow needs a complete, bounded snapshot to detect an earlier write. */
export function createNpmTimeoutDiscussion(
  origin: string,
  repository: string,
  issue: number,
  token: string,
  send: Fetch,
) {
  const call = forgejoTransport(
    { forgeAccess: { url: origin, token }, timeoutMs: 10_000, dryRun: false, dryRunRepos: new Set<string>() },
    send,
  );
  const target = '/issues/' + issue;
  return {
    async writer() {
      const id = row(await call('', 'GET', '/user', undefined, limit))?.id;
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new Error('npm_ticket_writer_unknown');
      return id;
    },
    async issueState() {
      const ticket = row(await call(repository, 'GET', target, undefined, limit));
      if (
        ticket?.number !== issue ||
        ticket.pull_request != null ||
        (ticket.state !== 'open' && ticket.state !== 'closed')
      )
        throw new Error('npm_ticket_unverified');
      return ticket.state;
    },
    async comments() {
      let paging: { total: string | null; next: boolean } | undefined;
      const comments = await call(repository, 'GET', target + '/comments?page=1&limit=50', undefined, limit, (info) => {
        paging = info;
      });
      if (
        !paging ||
        !Array.isArray(comments) ||
        comments.length >= 50 ||
        paging.next ||
        (paging.total !== null && (!/^\d+$/.test(paging.total) || Number(paging.total) !== comments.length))
      )
        throw new Error('npm_ticket_comments_incomplete');
      return comments.map((value) => {
        const entry = row(value);
        const author = row(entry?.user)?.id;
        if (typeof entry?.body !== 'string' || typeof author !== 'number')
          throw new Error('npm_ticket_comments_incomplete');
        return { body: entry.body, author };
      });
    },
    async comment(body: string) {
      await call(repository, 'POST', target + '/comments', { body }, limit);
    },
  };
}
