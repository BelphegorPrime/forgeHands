import { execFileSync } from 'node:child_process';
import { readCappedBody } from '../src/forge/knowledge.ts';
import { rcRolloutConfirmationTitle } from '../src/release/operator-rollout.ts';
import { decodeRecord } from '../src/utils/decoder.ts';
import { verifyPublishedRcImage } from './rc-image-check.ts';
import { parseRolloutOutcome, publishRolloutTicket } from './rc-rollout-ticket.ts';

function need(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

const releasePaths = ['CHANGELOG.md', 'openapi.yaml', 'package-lock.json', 'package.json'];

function rolloutTicket(git: (...args: string[]) => string, commitSha: string, version: string) {
  const oid = /^[0-9a-f]{40}$/;
  const [commit, base, mergedProposal, ...otherParents] = git('rev-list', '--parents', '-n1', commitSha).split(' ');
  if (commit !== commitSha || !oid.test(base ?? '') || otherParents.length) return null;
  const proposal = mergedProposal ?? commit;
  const [head, source, ...parents] = git('rev-list', '--parents', '-n1', proposal).split(' ');
  if (head !== proposal || !oid.test(source ?? '') || parents.length) return null;

  // Only an immutable proposal commit can supply the ticket hint. Never use editable PR metadata.
  const message = git('show', '-s', '--format=%B', proposal);
  const proof = /^Release intent: issue #([1-9][0-9]{0,8}), comment ([1-9][0-9]{0,15}); source ([0-9a-f]{40})\.$/;
  const lines = message.split('\n');
  const markerLines = lines.filter((line) => line.startsWith('Release intent:'));
  const match = markerLines.length === 1 ? proof.exec(markerLines[0]) : null;
  if (lines[0] !== 'chore: release ' + version || !match || match[3] !== source) return null;
  const changes = (from: string, to: string) =>
    git('diff', '--name-only', '--no-renames', '-z', from, to, '--').split('\0').filter(Boolean).sort().join('\0');
  if (changes(source, proposal) !== releasePaths.join('\0') || changes(base, commit) !== releasePaths.join('\0')) {
    return null;
  }
  if (mergedProposal && git('diff', '--name-only', proposal, commit, '--', ...releasePaths)) return null;
  return { issue: Number(match[1]), commandId: Number(match[2]), proposal };
}

export async function validateRcRolloutDispatch(
  [tag, commitSha, digest, extra]: string[],
  env: NodeJS.ProcessEnv,
  cwd = process.cwd(),
  send: typeof fetch = fetch,
  outcome = parseRolloutOutcome('true', undefined),
) {
  const {
    FORGEJO_SERVER_URL,
    FORGEJO_REPOSITORY,
    FORGEJO_TOKEN,
    RC_WORKFLOW_REF,
    RC_WORKFLOW_ACTOR,
    RC_PUBLISH_APPROVER,
    RC_WORKFLOW_SHA,
    RC_ROLLOUT_RUN_ID,
    RC_ROLLOUT_EVENT,
  } = env;
  // The released repository is the one this workflow runs in; the confirmation is bound to it.
  const repository = (FORGEJO_REPOSITORY ?? '').toLowerCase();
  need(
    !extra && tag && commitSha && digest && rcRolloutConfirmationTitle({ repository, tag, commitSha, digest }),
    'invalid_rc_identity',
  );
  need(
    FORGEJO_SERVER_URL === 'https://git.szb.marcel.codes' &&
      /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(repository) &&
      FORGEJO_TOKEN &&
      RC_WORKFLOW_REF === 'refs/heads/master' &&
      RC_ROLLOUT_EVENT === 'workflow_dispatch' &&
      RC_PUBLISH_APPROVER &&
      RC_WORKFLOW_ACTOR === RC_PUBLISH_APPROVER &&
      RC_WORKFLOW_SHA &&
      RC_ROLLOUT_RUN_ID &&
      /^[1-9][0-9]{0,15}$/.test(RC_ROLLOUT_RUN_ID),
    'rollout_confirmation_not_authorized',
  );
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
    }).trim();
  need(
    git('rev-parse', 'HEAD') === RC_WORKFLOW_SHA &&
      git('rev-parse', 'refs/remotes/origin/master') === RC_WORKFLOW_SHA &&
      git('rev-parse', '--verify', 'refs/tags/' + tag + '^{commit}') === commitSha &&
      git('rev-list', '--first-parent', 'HEAD').split('\n').includes(commitSha),
    'rc_tag_not_on_protected_history',
  );
  const artifact = await verifyPublishedRcImage(tag, commitSha, send);
  need(artifact.digest === digest, 'deployed_image_does_not_match_rc');
  const response = await send(
    new URL('/api/v1/repos/' + FORGEJO_REPOSITORY + '/releases/tags/' + tag, FORGEJO_SERVER_URL),
    { headers: { authorization: 'token ' + FORGEJO_TOKEN }, redirect: 'error', signal: AbortSignal.timeout(10_000) },
  );
  need(response.ok, 'verified_rc_receipt_required');
  const bytes = await readCappedBody(response, 256 * 1024);
  const decoded = decodeRecord(bytes ? JSON.parse(new TextDecoder().decode(bytes)) : null);
  const release = decoded.ok ? decoded.value : null;
  need(
    release?.tag_name === tag &&
      release.draft === false &&
      release.prerelease === true &&
      typeof release.body === 'string' &&
      release.body.split('\n').includes('Merge commit: ' + commitSha) &&
      release.body.split('\n').includes('Verified image: ' + artifact.image + '@' + digest),
    'verified_rc_receipt_required',
  );
  let target: ReturnType<typeof rolloutTicket> = null;
  try {
    target = rolloutTicket(git, commitSha, tag);
  } catch {
    // A missing advisory link must not invalidate an otherwise verified confirmation.
  }
  let ticketStatus: Awaited<ReturnType<typeof publishRolloutTicket>> | undefined;
  if (env.RC_TICKET_FEEDBACK === '1') {
    need(target, 'rollout_ticket_not_verified');
    ticketStatus = await publishRolloutTicket(
      { ...target, tag, commitSha, digest, runId: RC_ROLLOUT_RUN_ID, approver: RC_PUBLISH_APPROVER, outcome },
      { approvedIssue: env.RC_FEEDBACK_ISSUE, token: env.RC_TICKET_FEEDBACK_TOKEN },
      send,
    );
  }
  return {
    ...(ticketStatus ? { ticketStatus } : {}),
    ...(outcome.kind === 'failed' ? { failures: outcome.failures } : {}),
    ...(target && outcome.kind === 'passed'
      ? {
          ticketUpdate: {
            issueUrl: FORGEJO_SERVER_URL + '/' + FORGEJO_REPOSITORY + '/issues/' + target.issue,
            proposalCommit: target.proposal,
            comment: [
              'RC rollout confirmed by the operator for `' + tag + '`.',
              'Git commit: `' + commitSha + '`',
              'Verified image: `' + artifact.image + '@' + digest + '`',
              'Forgejo confirmation run ID: `' + RC_ROLLOUT_RUN_ID + '`',
            ].join('\n\n'),
          },
        }
      : {}),
    status: outcome.kind === 'passed' ? 'confirmed' : 'failed',
    kind: 'operator-attestation',
    runId: RC_ROLLOUT_RUN_ID,
    tag,
    commitSha,
    digest,
  } as const;
}

if (import.meta.main) {
  try {
    const outcome = parseRolloutOutcome(process.env.RC_ROLLOUT_TESTED, process.env.RC_ROLLOUT_FAILURES);
    const result = await validateRcRolloutDispatch(process.argv.slice(2), process.env, undefined, undefined, outcome);
    process.stdout.write(JSON.stringify(result) + '\n');
    if (result.status !== 'confirmed') process.exitCode = 1;
  } catch (error) {
    const reason = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'unverified_rollout';
    process.stdout.write(JSON.stringify({ status: 'blocked', reason }) + '\n');
    process.exitCode = 1;
  }
}
