import { decodeRecord } from '../src/utils/decoder.ts';
import { pipelineGitTags } from './rc-git-tags.ts';
import { verifyPublishedRcImage } from './rc-image-check.ts';

const primary = 'https://git.szb.marcel.codes';
const project = 'marcel/forgehands';
const isCommit = (sha: string) => /^[0-9a-f]{40}$/.test(sha) && /[1-9a-f]/.test(sha);

function must(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

export async function recordVerifiedPrerelease(
  input: { api: URL; token: string; tag: string; commitSha: string; image: string; digest: string },
  send: typeof fetch = fetch,
) {
  const { api, token, tag, image, digest, commitSha } = input;
  const prerelease = tag.includes('-rc.');
  must(
    /^v[0-9]+\.[0-9]+\.[0-9]+(?:-rc\.[1-9][0-9]*)?$/.test(tag) &&
      isCommit(commitSha) &&
      image === 'ghcr.io/belphegorprime/forgehands' &&
      /^sha256:[0-9a-f]{64}$/.test(digest),
    'invalid_release_record',
  );
  const statusLine = 'Verified image: ' + image + '@' + digest;
  const shaLine = 'Merge commit: ' + commitSha;
  const headers = { authorization: 'token ' + token, 'content-type': 'application/json' };
  const request = (path: string, method: 'GET' | 'POST', payload?: unknown) =>
    send(new URL(path, api), {
      headers,
      method,
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
  const read = async () => {
    const response = await request('releases/tags/' + tag, 'GET');
    if (response.status === 404) return null;
    must(response.ok, 'release_record_unavailable');
    const decoded = decodeRecord(await response.json());
    const row = decoded.ok ? decoded.value : null;
    must(
      row?.tag_name === tag &&
        row.target_commitish === commitSha &&
        row.prerelease === prerelease &&
        row.draft === false &&
        typeof row.id === 'number' &&
        Number.isSafeInteger(row.id) &&
        row.id > 0 &&
        typeof row.body === 'string' &&
        row.body.split('\n').includes(statusLine) &&
        row.body.split('\n').includes(shaLine),
      'release_record_conflict',
    );
    return row.id;
  };
  const existing = await read();
  if (existing !== null)
    return { status: 'already_recorded', release: existing, tag, commitSha, image, digest } as const;
  // A lost response is ambiguous. Look only, never issue a second create in the same attempt.
  let acknowledged = false;
  try {
    const response = await request('releases', 'POST', {
      tag_name: tag,
      target_commitish: commitSha,
      name: tag,
      body: shaLine + '\n' + statusLine + '\n\nAMD64 and ARM64 were verified for this immutable image index.',
      draft: false,
      prerelease,
    });
    acknowledged = response.ok;
    await response.body?.cancel();
  } catch {
    // Reconcile below.
  }
  const created = await read();
  must(created !== null, 'release_record_unconfirmed');
  return {
    status: acknowledged ? 'recorded' : 'already_recorded',
    release: created,
    tag,
    commitSha,
    image,
    digest,
  } as const;
}

if (import.meta.main) {
  try {
    const [tag, commitSha, extra] = process.argv.slice(2);
    const { FORGEJO_SERVER_URL, FORGEJO_REPOSITORY, TAG_TOKEN, RC_PUBLISH_APPROVER, RC_WORKFLOW_ACTOR } = process.env;
    must(
      !extra &&
        tag &&
        (tag.includes('-rc.') || process.env.RC_STABLE_CONFIRMATION_ENABLED === '1') &&
        isCommit(commitSha ?? '') &&
        FORGEJO_SERVER_URL === primary &&
        FORGEJO_REPOSITORY?.toLowerCase() === project &&
        TAG_TOKEN &&
        RC_PUBLISH_APPROVER &&
        RC_PUBLISH_APPROVER === RC_WORKFLOW_ACTOR,
      'release_not_confirmed',
    );
    const { waitForPublishedRcImage } = await import('./rc-image-check.ts');
    const artifact = await waitForPublishedRcImage(tag, commitSha, verifyPublishedRcImage);
    const observed = await pipelineGitTags(process.cwd(), project).observe(project, tag);
    must(observed.kind === 'present' && observed.commitSha === commitSha, 'release_tag_not_verified');
    const result = await recordVerifiedPrerelease({
      api: new URL('/api/v1/repos/' + FORGEJO_REPOSITORY + '/', primary),
      token: TAG_TOKEN,
      tag,
      commitSha,
      image: artifact.image,
      digest: artifact.digest,
    });
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    const reason =
      error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'unverified_release_record';
    process.stdout.write(JSON.stringify({ status: 'blocked', reason }) + '\n');
    process.exitCode = 1;
  }
}
