import { execFileSync } from 'node:child_process';
import { readCappedBody } from '../src/forge/knowledge.ts';
import { rcRolloutConfirmationTitle } from '../src/release/operator-rollout.ts';
import { decodeRecord } from '../src/utils/decoder.ts';
import { verifyPublishedRcImage } from './rc-image-check.ts';

function need(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

export async function validateRcRolloutDispatch(
  [tag, commitSha, digest, extra]: string[],
  env: NodeJS.ProcessEnv,
  cwd = process.cwd(),
  send: typeof fetch = fetch,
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
  need(
    !extra && tag && commitSha && digest && rcRolloutConfirmationTitle({ tag, commitSha, digest }),
    'invalid_rc_identity',
  );
  need(
    FORGEJO_SERVER_URL === 'https://git.szb.marcel.codes' &&
      FORGEJO_REPOSITORY?.toLowerCase() === 'marcel/forgehands' &&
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
  return {
    status: 'confirmed',
    kind: 'operator-attestation',
    runId: RC_ROLLOUT_RUN_ID,
    tag,
    commitSha,
    digest,
  } as const;
}

if (import.meta.main) {
  try {
    process.stdout.write(JSON.stringify(await validateRcRolloutDispatch(process.argv.slice(2), process.env)) + '\n');
  } catch (error) {
    const reason = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'unverified_rollout';
    process.stdout.write(JSON.stringify({ status: 'blocked', reason }) + '\n');
    process.exitCode = 1;
  }
}
