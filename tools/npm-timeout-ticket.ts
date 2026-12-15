import { createHash } from 'node:crypto';
import { createNpmTimeoutDiscussion } from '../src/forge/forgejo/npm-timeout-discussion.ts';
import type { ConfirmedNpmRelease } from './npm-release-evidence.ts';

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
  const discussion = createNpmTimeoutDiscussion(root.origin, release.repository, issue, token, send);
  const writer = await discussion.writer();
  const matching = async () => {
    const comments = await discussion.comments();
    const count = comments.filter((entry) => entry.author === writer && entry.body.split('\n').includes(marker)).length;
    if (count > 1) throw new Error('npm_ticket_feedback_ambiguous');
    return count === 1;
  };

  if ((await discussion.issueState()) === 'closed') return 'ticket_closed' as const;
  if (await matching()) return 'already_recorded' as const;
  if (!(await stillApproved())) return 'release_evidence_changed' as const;
  if ((await discussion.issueState()) === 'closed') return 'ticket_closed' as const;
  const body = [
    marker,
    'The npm artifact did not become available before the verification timeout. Check the registry and publishing run, then retry verification for this exact release.',
    'Version: `' + release.version + '` · Tag: `' + release.tag + '` · Git commit: `' + release.commitSha + '`',
    '[Changelog at the release commit](' + changelogUrl + ')',
    'No deployment draft was created. This ticket remains open.',
  ].join('\n\n');
  try {
    await discussion.comment(body);
  } catch {
    // The response can be lost after creation. Read back once; never send a second POST in this run.
  }
  if (!(await matching())) throw new Error('npm_ticket_feedback_unconfirmed');
  return 'recorded' as const;
}
