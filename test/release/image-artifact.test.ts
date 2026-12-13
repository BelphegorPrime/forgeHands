import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { verifyPublishedRcImage } from '../../tools/rc-image-check.ts';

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
    ['missing', 'image_registry_unavailable'],
    ['stale-arm', 'image_revision_or_version_mismatch'],
    ['wrong-bytes', 'image_digest_mismatch'],
    ['unsafe-redirect', 'unsafe_image_redirect'],
  ] as const) {
    await assert.rejects(verifyPublishedRcImage(tag, revision, fixture(mode).fetcher), new RegExp(reason));
  }
});
