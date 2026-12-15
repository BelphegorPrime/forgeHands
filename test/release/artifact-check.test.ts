// @ts-nocheck -- the fakes implement only the calls under test; their shapes are checked by the behaviour they drive.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { checkArtifact, containerTagForms } from '../../src/release/artifact-check.ts';

const manifest = Buffer.from('{"schemaVersion":2,"manifests":[]}');
const digest = 'sha256:' + createHash('sha256').update(manifest).digest('hex');
const tarball = Buffer.from('package bytes');
const integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64');

// A fake registry: the first manifest request asks for a bearer token (as ghcr.io does), the token is anonymous and names the scope.
function registry(manifests: Record<string, { body: Buffer; digest?: string; status?: number }>) {
  const requests: string[] = [];
  const send = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    requests.push(url.pathname + url.search);
    if (url.host === 'auth.ghcr.test') {
      assert.equal(headers.get('authorization'), null, 'no credentials are sent to the token endpoint');
      assert.equal(url.searchParams.get('scope'), 'repository:team/app:pull');
      assert.equal(url.searchParams.get('service'), 'ghcr.io');
      return Response.json({ token: 'anonymous-pull' });
    }
    if (url.host !== 'ghcr.io') throw new Error('unexpected host ' + url.host);
    if (!headers.get('authorization')) {
      return new Response(null, {
        status: 401,
        headers: {
          'www-authenticate':
            'Bearer realm="https://auth.ghcr.test/token",service="ghcr.io",scope="repository:team/app:pull"',
        },
      });
    }
    assert.equal(headers.get('authorization'), 'Bearer anonymous-pull');
    const tag = url.pathname.split('/manifests/')[1];
    const found = manifests[tag];
    if (!found) return new Response('{}', { status: 404 });
    return new Response(found.body, {
      status: found.status ?? 200,
      headers:
        found.digest === undefined ? { 'docker-content-digest': digest } : { 'docker-content-digest': found.digest },
    });
  }) as typeof fetch;
  return { send, requests };
}

test('a container image is found under the second tag form, the prerelease without the leading v', async () => {
  const { send, requests } = registry({ '1.2.0-rc.1': { body: manifest } });
  const result = await checkArtifact(
    { kind: 'container', image: 'ghcr.io/team/app' },
    'v{version}',
    '1.2.0-rc.1',
    send,
  );
  assert.deepEqual(result, {
    status: 'found',
    kind: 'container',
    image: 'ghcr.io/team/app',
    tag: '1.2.0-rc.1',
    digest,
  });
  assert.deepEqual(
    requests.filter((path) => path.includes('/manifests/')),
    // Each form is asked twice: anonymously, then with the token the challenge gave.
    [
      '/v2/team/app/manifests/v1.2.0-rc.1',
      '/v2/team/app/manifests/v1.2.0-rc.1',
      '/v2/team/app/manifests/1.2.0-rc.1',
      '/v2/team/app/manifests/1.2.0-rc.1',
    ],
  );
});

test('a container image with no tag in any form is missing, and an unreadable registry is never missing', async () => {
  const absent = registry({});
  assert.deepEqual(
    await checkArtifact({ kind: 'container', image: 'ghcr.io/team/app' }, 'v{version}', '1.2.0', absent.send),
    {
      status: 'missing',
    },
  );
  const broken = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === 'auth.ghcr.test') return Response.json({ token: 'anonymous-pull' });
    if (!new Headers(init?.headers).get('authorization'))
      return new Response(null, {
        status: 401,
        headers: { 'www-authenticate': 'Bearer realm="https://auth.ghcr.test/token"' },
      });
    return new Response('down', { status: 503 });
  }) as typeof fetch;
  assert.deepEqual(
    await checkArtifact({ kind: 'container', image: 'ghcr.io/team/app' }, 'v{version}', '1.2.0', broken),
    {
      status: 'unavailable',
      reason: 'registry_unavailable',
    },
  );
});

test('a manifest whose digest header is not the digest of its own bytes is a mismatch, not a found artifact', async () => {
  const { send } = registry({ 'v1.2.0': { body: manifest, digest: 'sha256:' + 'c'.repeat(64) } });
  assert.deepEqual(await checkArtifact({ kind: 'container', image: 'ghcr.io/team/app' }, 'v{version}', '1.2.0', send), {
    status: 'mismatch',
    reason: 'digest_mismatch',
  });
});

test('the tag forms are the configured templates, and a prerelease also takes the other spelling of its version', () => {
  assert.deepEqual(containerTagForms({}, 'v{version}', '1.2.0'), ['v1.2.0']);
  assert.deepEqual(containerTagForms({}, 'v{version}', '1.2.0-rc.1'), ['v1.2.0-rc.1', '1.2.0-rc.1']);
  assert.deepEqual(containerTagForms({ tagForms: ['v{version}', 'sha-{version}'] }, 'v{version}', '1.2.0'), [
    'v1.2.0',
    'sha-1.2.0',
  ]);
  assert.deepEqual(containerTagForms({ tagForms: ['1.2.0-rc.1'] }, 'v{version}', '1.2.0-rc.1'), [
    '1.2.0-rc.1',
    'v1.2.0-rc.1',
  ]);
});

test('a token challenge that points off https is not followed, and the artifact stays unavailable', async () => {
  const send = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (!new Headers(init?.headers).get('authorization'))
      return new Response(null, {
        status: 401,
        headers: { 'www-authenticate': 'Bearer realm="http://auth.ghcr.test/token"' },
      });
    throw new Error('the token endpoint is not called');
  }) as typeof fetch;
  assert.deepEqual(await checkArtifact({ kind: 'container', image: 'ghcr.io/team/app' }, 'v{version}', '1.2.0', send), {
    status: 'unavailable',
    reason: 'registry_auth_unavailable',
  });
});

function npmRegistry(options: { tarball?: Buffer; metadataIntegrity?: string; status?: number }) {
  const version = '1.2.0';
  const tarballUrl = 'https://registry.example/@team/app/-/app-1.2.0.tgz';
  return (async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('.tgz')) return new Response(options.tarball ?? tarball);
    if (url.pathname.endsWith('/' + version) || url.pathname.endsWith('/1.2.0')) {
      if (options.status) return new Response('{}', { status: options.status });
      return Response.json({
        name: '@team/app',
        version,
        dist: { integrity: options.metadataIntegrity ?? integrity, tarball: tarballUrl },
      });
    }
    throw new Error('unexpected ' + url.pathname);
  }) as typeof fetch;
}

test('an npm version is found when its tarball hashes to the integrity the registry names', async () => {
  const result = await checkArtifact(
    { kind: 'npm', package: '@team/app', registry: 'https://registry.example' },
    'v{version}',
    '1.2.0',
    npmRegistry({}),
  );
  assert.deepEqual(result, { status: 'found', kind: 'npm', package: '@team/app', version: '1.2.0', integrity });
});

test('an npm tarball that does not hash to the registry integrity is a mismatch, and an unpublished version is missing', async () => {
  const npm = { kind: 'npm' as const, package: '@team/app', registry: 'https://registry.example' };
  assert.deepEqual(await checkArtifact(npm, 'v{version}', '1.2.0', npmRegistry({ tarball: Buffer.from('other') })), {
    status: 'mismatch',
    reason: 'npm_tarball_integrity_mismatch',
  });
  assert.deepEqual(await checkArtifact(npm, 'v{version}', '1.2.0', npmRegistry({ status: 404 })), {
    status: 'missing',
  });
  assert.deepEqual(await checkArtifact(npm, 'v{version}', '1.2.0', npmRegistry({ status: 503 })), {
    status: 'unavailable',
    reason: 'npm_registry_unavailable',
  });
});
