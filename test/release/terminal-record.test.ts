import assert from 'node:assert/strict';
import test from 'node:test';
import { recordVerifiedPrerelease } from '../../tools/rc-record-release.ts';

const input = {
  api: new URL('https://forge.example/api/v1/repos/example/repo/'),
  token: 'test-fixture',
  tag: 'v1.0.0-rc.9',
  commitSha: 'a'.repeat(40),
  image: 'ghcr.io/belphegorprime/forgehands',
  digest: 'sha256:' + 'b'.repeat(64),
};

function fixture(responseLost = false) {
  let artifact: Record<string, unknown> | null = null;
  let creates = 0;
  const send: typeof fetch = async (target, init) => {
    const url = new URL(String(target));
    assert.equal(url.origin, input.api.origin);
    if (init?.method === 'GET') {
      assert.equal(url.pathname, '/api/v1/repos/example/repo/releases/tags/' + input.tag);
      return artifact ? Response.json(artifact) : new Response(null, { status: 404 });
    }
    assert.equal(init?.method, 'POST');
    assert.equal(url.pathname, '/api/v1/repos/example/repo/releases');
    creates += 1;
    artifact = { ...JSON.parse(String(init?.body)), id: 21 };
    if (responseLost) throw new Error('test connection lost');
    return Response.json(artifact, { status: 201 });
  };
  return { send, count: () => creates };
}

test('the verified prerelease receipt durably binds tag, exact commit and image digest, once', async () => {
  const { send, count } = fixture();
  const result = await recordVerifiedPrerelease(input, send);
  assert.deepEqual(result, {
    status: 'recorded',
    release: 21,
    tag: input.tag,
    commitSha: input.commitSha,
    image: input.image,
    digest: input.digest,
  });
  assert.equal((await recordVerifiedPrerelease(input, send)).status, 'already_recorded');
  await assert.rejects(
    recordVerifiedPrerelease({ ...input, digest: 'sha256:' + 'c'.repeat(64) }, send),
    /release_record_conflict/,
  );
  assert.equal(count(), 1);
});

test('a lost release-create response is reconciled by reading the same exact receipt', async () => {
  const { send, count } = fixture(true);
  assert.equal((await recordVerifiedPrerelease(input, send)).status, 'already_recorded');
  assert.equal(count(), 1);
});
