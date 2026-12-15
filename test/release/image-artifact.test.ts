import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { verifyPublishedRcImage, waitForPublishedRcImage } from '../../tools/rc-image-check.ts';

const tag = 'v1.0.0-rc.9';
const version = tag.slice(1);
const revision = 'a'.repeat(40);
const digest = (body: string) => 'sha256:' + createHash('sha256').update(body).digest('hex');

function fixture(mode: 'ok' | 'stale-arm' | 'wrong-bytes' | 'missing' | 'unsafe-redirect') {
  const values = new Map<string, Response>();
  const entries = [];
  for (const architecture of ['amd64', 'arm64']) {
    const config = JSON.stringify({
      architecture,
      os: 'linux',
      config: {
        Labels: {
          'org.opencontainers.image.revision':
            architecture === 'arm64' && mode === 'stale-arm' ? 'b'.repeat(40) : revision,
          'org.opencontainers.image.version': version,
        },
      },
    });
    const blob = digest(config);
    if (architecture === 'arm64') {
      values.set(
        '/blobs/' + blob,
        new Response(null, {
          status: 307,
          headers: {
            location:
              mode === 'unsafe-redirect'
                ? 'https://example.test/not-ghcr'
                : 'https://pkg-containers.githubusercontent.com/config',
          },
        }),
      );
      values.set('/config', new Response(config));
    } else {
      values.set('/blobs/' + blob, new Response(mode === 'wrong-bytes' ? '{}' : config));
    }
    const manifest = JSON.stringify({ config: { digest: blob } });
    const ref = digest(manifest);
    values.set('/manifests/' + ref, new Response(manifest));
    entries.push({ digest: ref, platform: { architecture, os: 'linux' } });
  }
  const index = JSON.stringify({ manifests: entries });
  const imageDigest = digest(index);
  values.set(
    '/manifests/' + version,
    mode === 'missing'
      ? new Response(null, { status: 404 })
      : new Response(index, {
          headers: { 'docker-content-digest': imageDigest },
        }),
  );
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/token') {
      assert.equal(url.origin, 'https://ghcr.io');
      assert.equal(url.searchParams.get('scope'), 'repository:belphegorprime/forgehands:pull');
      return Response.json({ token: 'fixture' });
    }
    if (url.pathname === '/config') {
      assert.equal(url.origin, 'https://pkg-containers.githubusercontent.com');
      assert.equal(new Headers(init?.headers).get('authorization'), null);
    } else {
      assert.equal(url.origin, 'https://ghcr.io');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture');
    }
    const response = values.get(url.pathname.replace('/v2/belphegorprime/forgehands', ''));
    assert.ok(response);
    return response;
  };
  return { fetcher, imageDigest };
}

test('published RC image evidence binds both platform configs and the immutable index to the exact merge', async () => {
  const { fetcher, imageDigest } = fixture('ok');
  assert.deepEqual(await verifyPublishedRcImage(tag, revision, fetcher), {
    status: 'verified',
    image: 'ghcr.io/belphegorprime/forgehands',
    version,
    commitSha: revision,
    digest: imageDigest,
  });
});

test('missing release alias, a stale platform, corrupted blobs and unsafe redirects block image evidence', async () => {
  for (const [mode, reason] of [
    ['missing', 'image_release_alias_not_found'],
    ['stale-arm', 'image_revision_or_version_mismatch'],
    ['wrong-bytes', 'image_digest_mismatch'],
    ['unsafe-redirect', 'unsafe_image_redirect'],
  ] as const) {
    await assert.rejects(verifyPublishedRcImage(tag, revision, fixture(mode).fetcher), new RegExp(reason));
  }
});

test('publication wait verifies a late alias and preserves the exact tag and commit', async () => {
  let checks = 0;
  let time = 0;
  const wait = async (ms: number) => {
    time += ms;
  };
  const result = await waitForPublishedRcImage(
    tag,
    revision,
    async (t, r) => {
      assert.equal(t, tag);
      assert.equal(r, revision);
      return verifyPublishedRcImage(t, r, fixture(++checks <= 2 ? 'missing' : 'ok').fetcher);
    },
    () => time,
    wait,
  );
  assert.equal(checks, 3);
  assert.equal(time, 45_000);
  assert.equal(result.commitSha, revision);
});

test('missing alias produces a distinct timeout after 60 minutes; auth and content errors fail immediately', async () => {
  let time = 0;
  let checks = 0;
  const wait = async (ms: number) => {
    time += ms;
  };
  await assert.rejects(
    waitForPublishedRcImage(
      tag,
      revision,
      async () => {
        checks++;
        throw new Error('image_release_alias_not_found');
      },
      () => time,
      wait,
    ),
    /image_release_alias_timeout/,
  );
  assert.equal(time, 60 * 60_000);
  assert.ok(checks > 2 && checks < 70);
  for (const reason of ['image_registry_unavailable', 'image_digest_mismatch', 'image_revision_or_version_mismatch']) {
    await assert.rejects(
      waitForPublishedRcImage(
        tag,
        revision,
        async () => {
          throw new Error(reason);
        },
        () => time,
        async () => assert.fail('must not sleep for ' + reason),
      ),
      new RegExp(reason),
    );
  }
});
