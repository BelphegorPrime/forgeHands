import { createHash } from 'node:crypto';
import { readCappedBody } from '../src/forge/knowledge.ts';
import { decodeRecord } from '../src/utils/decoder.ts';
import type { ConfirmedNpmRelease } from './npm-release-evidence.ts';

const row = (value: unknown) => {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : null;
};

/** Called only by the protected verifier after rechecking the immutable release evidence. */
export async function publishNpmTimeoutTicket(
  root: URL,
  release: ConfirmedNpmRelease,
  issue: number,
  changelogUrl: string,
  token: string,
  stillApproved: () => Promise<boolean>,
  send: typeof fetch,
) {
  const marker =
    '<!-- forgehands-npm-timeout:' +
    createHash('sha256')
      .update(
        JSON.stringify([release.repository, issue, release.tag, release.version, release.commitSha, release.integrity]),
      )
      .digest('hex') +
    ' -->';
  const issuePath = 'issues/' + issue;
  const commentsPath = issuePath + '/comments';
  const request = (url: URL, body?: string) =>
    send(url, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: { authorization: 'token ' + token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify({ body }),
    });
  const read = async (response: Response) => {
    if (!response.ok) throw new Error('npm_ticket_unavailable');
    const data = await readCappedBody(response, 512 * 1024);
    if (!data) throw new Error('npm_ticket_unavailable');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)) as unknown;
  };
  const writer = row(await read(await request(new URL('/api/v1/user', root))))?.id;
  if (typeof writer !== 'number' || !Number.isSafeInteger(writer) || writer < 1)
    throw new Error('npm_ticket_writer_unknown');
  const issueState = async () => {
    const ticket = row(await read(await request(new URL(issuePath, root))));
    if (
      ticket?.number !== issue ||
      ticket.pull_request != null ||
      (ticket.state !== 'open' && ticket.state !== 'closed')
    )
      throw new Error('npm_ticket_unverified');
    return ticket.state;
  };
  const matching = async () => {
    const response = await request(new URL(commentsPath + '?page=1&limit=50', root));
    const total = response.headers.get('x-total-count');
    const comments = await read(response);
    if (
      !Array.isArray(comments) ||
      comments.length >= 50 ||
      /rel\s*=\s*["']?next\b/i.test(response.headers.get('link') ?? '') ||
      (total !== null && (!/^\d+$/.test(total) || Number(total) !== comments.length))
    )
      throw new Error('npm_ticket_comments_incomplete');
    let count = 0;
    for (const comment of comments) {
      const entry = row(comment);
      if (typeof entry?.body !== 'string' || typeof row(entry.user)?.id !== 'number')
        throw new Error('npm_ticket_comments_incomplete');
      if (row(entry.user)?.id === writer && entry.body.split('\n').includes(marker)) count++;
    }
    if (count > 1) throw new Error('npm_ticket_feedback_ambiguous');
    return count === 1;
  };

  if ((await issueState()) === 'closed') return 'ticket_closed' as const;
  if (await matching()) return 'already_recorded' as const;
  if (!(await stillApproved())) return 'release_evidence_changed' as const;
  if ((await issueState()) === 'closed') return 'ticket_closed' as const;
  const body = [
    marker,
    'The npm artifact did not become available before the verification timeout. Check the registry and publishing run, then retry verification for this exact release.',
    'Version: `' + release.version + '` · Tag: `' + release.tag + '` · Git commit: `' + release.commitSha + '`',
    '[Changelog at the release commit](' + changelogUrl + ')',
    'No deployment draft was created. This ticket remains open.',
  ].join('\n\n');
  try {
    const result = await request(new URL(commentsPath, root), body);
    await result.body?.cancel();
  } catch {
    // The response can be lost after creation. Read back once; never send a second POST in this run.
  }
  if (!(await matching())) throw new Error('npm_ticket_feedback_unconfirmed');
  return 'recorded' as const;
}
