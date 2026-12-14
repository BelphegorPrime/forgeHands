import { createHash } from 'node:crypto';
import { collectTicketSnapshot, type TicketSnapshotSource } from '../agent/ticket-snapshot.ts';
import type { Forge } from '../types/forge.ts';

type CatalogReadSource = TicketSnapshotSource & Pick<Forge, 'branchTip'>;
type TicketReceipt = {
  number: number;
  forgeState: 'open' | 'closed';
  digest: string;
  commentIds: readonly number[];
};
type CaptureResult =
  | { kind: 'captured'; repository: string; head: string; revision: string; tickets: [TicketReceipt, TicketReceipt] }
  | { kind: 'unavailable'; reason: 'invalid-scope' | 'incomplete-read' | 'changed-during-capture' };

const MAX_COMMENT_PAGES = 3;
const repoPart = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}$/;
const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/**
 * A bounded, read-only capture of one pair. Rechecking both sources detects observed changes,
 * not an atomic forge snapshot. A future caller must recapture before using advisory output.
 * The receipt deliberately exposes no issue bodies, comment text, or credentials.
 */
export async function captureCatalogRevision(
  source: CatalogReadSource,
  options: {
    repository: string;
    allowedRepositories: ReadonlySet<string>;
    branch: string;
    tickets: readonly [number, number];
    now: number;
    secrets?: readonly string[];
  },
): Promise<CaptureResult> {
  const {
    repository,
    allowedRepositories,
    branch,
    tickets: [first, second],
    now,
  } = options;
  const parts = repository.split('/');
  if (
    !allowedRepositories.has(repository) ||
    parts.length !== 2 ||
    !parts.every((part) => repoPart.test(part)) ||
    !branch.trim() ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    now > 8_640_000_000_000_000 ||
    first === second ||
    ![first, second].every((n) => Number.isSafeInteger(n) && n > 0)
  )
    return { kind: 'unavailable', reason: 'invalid-scope' };

  const secrets = [...(options.secrets ?? [])].filter(Boolean);
  async function capture(number: number): Promise<TicketReceipt | undefined> {
    const seen: { state?: 'open' | 'closed' } = {};
    const snapshot = await collectTicketSnapshot(
      {
        async getIssue(repo, issueNumber) {
          const issue = await source.getIssue(repo, issueNumber);
          if (issue?.state === 'open' || issue?.state === 'closed') seen.state = issue.state;
          return issue;
        },
        async listIssueCommentPage(repo, issueNumber, limit, page) {
          if (!source.listIssueCommentPage || page > MAX_COMMENT_PAGES) throw new Error('incomplete comment read');
          return source.listIssueCommentPage(repo, issueNumber, limit, page);
        },
      },
      repository,
      number,
      now,
      secrets,
    );
    if (!snapshot?.complete || !seen.state) return;
    const comments = [...snapshot.comments].sort((a, b) => a.id - b.id);
    return {
      number,
      forgeState: seen.state,
      digest: digest([snapshot.repository, snapshot.issue, seen.state, snapshot.title, snapshot.body, comments]),
      commentIds: comments.map((comment) => comment.id),
    };
  }

  try {
    const head = await source.branchTip(repository, branch);
    if (!head || !sha.test(head)) return { kind: 'unavailable', reason: 'incomplete-read' };
    const a = await capture(first);
    if (!a) return { kind: 'unavailable', reason: 'incomplete-read' };
    const b = await capture(second);
    if (!b) return { kind: 'unavailable', reason: 'incomplete-read' };
    const checkA = await capture(first);
    if (!checkA) return { kind: 'unavailable', reason: 'incomplete-read' };
    const checkB = await capture(second);
    if (!checkB) return { kind: 'unavailable', reason: 'incomplete-read' };
    const headAfter = await source.branchTip(repository, branch);
    if (!headAfter || !sha.test(headAfter)) return { kind: 'unavailable', reason: 'incomplete-read' };
    if (headAfter !== head || a.digest !== checkA.digest || b.digest !== checkB.digest)
      return { kind: 'unavailable', reason: 'changed-during-capture' };

    // A revision is a canonical identity for the same pair regardless of suggested relationship direction.
    const canonical = first < second ? [a.digest, b.digest] : [b.digest, a.digest];
    return {
      kind: 'captured',
      repository,
      head,
      revision: digest([repository, branch, head, ...canonical]),
      tickets: [a, b],
    };
  } catch {
    return { kind: 'unavailable', reason: 'incomplete-read' };
  }
}
