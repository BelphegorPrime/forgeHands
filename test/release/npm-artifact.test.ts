import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { verifyConfiguredNpmRelease, waitForConfiguredNpmRelease } from '../../tools/verify-npm-release.ts';

const name = '@team/app';
const version = '2.1.0-rc.2';
const blob = Buffer.from('mock archive bytes; verifier never unpacks or executes');
const integrity = 'sha512-' + createHash('sha512').update(blob).digest('base64');
const registry = 'https://packages.example/api/npm';
const archiveUrl = registry + '/@team/app/-/app-' + version + '.tgz';
const config = JSON.stringify({ 'team/app': { artifact_check: { kind: 'npm', package: name, registry } } });
const args = ['team/app', version, integrity];
const valid = { name, version, dist: { tarball: archiveUrl, integrity } };

function fixture(metadata: unknown = valid, archive: string | Uint8Array<ArrayBuffer> = new Uint8Array(blob)) {
  const requests: string[] = [];
  const send: typeof fetch = async (input, init) => {
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    assert.equal(new Headers(init?.headers).get('authorization'), null);
    requests.push(String(input));
    return requests.length === 1 ? Response.json(metadata) : new Response(archive);
  };
  return { requests, send };
}

test('the configured exact prerelease returns an immutable integrity only after checking the actual bytes', async () => {
  const { requests, send } = fixture();
  assert.deepEqual(await verifyConfiguredNpmRelease(args, config, send), {
    status: 'verified',
    kind: 'npm',
    package: name,
    version,
    integrity,
  });
  assert.deepEqual(requests, [registry + '/@team%2Fapp/' + version, archiveUrl]);
});

test('wrong artifact identity or integrity never downloads archive bytes', async () => {
  for (const [metadata, message] of [
    [{ ...valid, version: '2.1.0' }, 'npm_metadata_identity_mismatch'],
    [{ ...valid, name: '@team/another' }, 'npm_metadata_identity_mismatch'],
    [{ ...valid, dist: { ...valid.dist, integrity: 'sha1-other' } }, 'npm_integrity_mismatch'],
  ] as const) {
    const { requests, send } = fixture(metadata);
    await assert.rejects(verifyConfiguredNpmRelease(args, config, send), { message });
    assert.equal(requests.length, 1);
  }
  const { send } = fixture(valid, 'different archive');
  await assert.rejects(verifyConfiguredNpmRelease(args, config, send), { message: 'npm_tarball_integrity_mismatch' });
});

test('untrusted archive destinations and redirects are not followed', async () => {
  for (const tarball of [
    'https://other.example/app.tgz',
    'https://packages.example/outside/app.tgz',
    archiveUrl + '?token=private',
    archiveUrl.replace('https://', 'https://user:pass@'),
    registry + '/%252e%252e/app.tgz',
  ]) {
    const { requests, send } = fixture({ ...valid, dist: { ...valid.dist, tarball } });
    await assert.rejects(verifyConfiguredNpmRelease(args, config, send), { message: 'unsafe_npm_tarball_url' });
    assert.equal(requests.length, 1);
  }
  await assert.rejects(
    verifyConfiguredNpmRelease(args, config, async () => new Response(null, { status: 302 })),
    { message: 'npm_registry_unavailable' },
  );
});

test('bad policy and mutable versions are rejected without requesting anything', async () => {
  const { requests, send } = fixture();
  await assert.rejects(verifyConfiguredNpmRelease(['team/app', 'latest', integrity], config, send), {
    message: 'invalid_npm_artifact_identity',
  });
  await assert.rejects(verifyConfiguredNpmRelease(args, config.replace('https:', 'http:'), send), {
    message: 'invalid_npm_registry',
  });
  await assert.rejects(verifyConfiguredNpmRelease(['team/unknown', version, integrity], config, send), {
    message: 'npm_artifact_not_configured',
  });
  assert.deepEqual(requests, []);
});

test('missing version, transport failure and oversized metadata or archive stay distinct', async () => {
  await assert.rejects(
    verifyConfiguredNpmRelease(args, config, async () => new Response(null, { status: 404 })),
    {
      message: 'npm_artifact_not_found',
    },
  );
  await assert.rejects(
    verifyConfiguredNpmRelease(args, config, async () => {
      throw new Error('sensitive response');
    }),
    {
      message: 'npm_registry_unavailable',
    },
  );
  await assert.rejects(
    verifyConfiguredNpmRelease(args, config, async () => new Response('x'.repeat(256 * 1024 + 1))),
    { message: 'npm_metadata_too_large' },
  );
  const oversized = fixture(valid, 'x'.repeat(16 * 1024 * 1024 + 1));
  await assert.rejects(verifyConfiguredNpmRelease(args, config, oversized.send), { message: 'npm_tarball_too_large' });
});

test('opt-in wait retries publication lag and temporary HTTP failure using one pinned artifact', async () => {
  const calls: string[] = [];
  const waits: number[] = [];
  let time = 0;
  const result = await waitForConfiguredNpmRelease(args, config, undefined, {
    now: () => time,
    delay: async (ms) => {
      waits.push(ms);
      time += ms;
    },
    send: async (input) => {
      calls.push(String(input));
      switch (calls.length) {
        case 1:
          return new Response(null, { status: 404 });
        case 2:
          return new Response(null, { status: 503 });
        case 3:
          return Response.json(valid);
        default:
          return new Response(new Uint8Array(blob));
      }
    },
  });
  assert.deepEqual(result, {
    status: 'verified',
    kind: 'npm',
    package: name,
    version,
    integrity,
    repository: 'team/app',
    attempts: 3,
  });
  assert.deepEqual(waits, [30_000, 60_000]);
  assert.deepEqual(calls, [...Array(3).fill(registry + '/@team%2Fapp/' + version), archiveUrl]);
});

test('budget exhaustion and a late success do not return verified or start another request', async () => {
  let calls = 0;
  await assert.rejects(
    waitForConfiguredNpmRelease(args, config, 30_000, {
      now: () => 0,
      delay: async () => assert.fail('must not sleep through the deadline'),
      send: async () => {
        calls++;
        return new Response(null, { status: 404 });
      },
    }),
    { message: 'npm_artifact_wait_timeout' },
  );
  assert.equal(calls, 1);
  let time = 0;
  const { send } = fixture();
  await assert.rejects(
    waitForConfiguredNpmRelease(args, config, 30_000, {
      now: () => time,
      send: async (input, init) => {
        const res = await send(input, init);
        if (String(input) === archiveUrl) time = 30_001;
        return res;
      },
    }),
    { message: 'npm_artifact_wait_timeout' },
  );
});

test('wait fails immediately on integrity, authorization, redirects and explicit retry-after', async () => {
  const opts = { delay: async () => assert.fail('must not retry') };
  const { send } = fixture(valid, 'changed bytes');
  await assert.rejects(waitForConfiguredNpmRelease(args, config, undefined, { ...opts, send }), {
    message: 'npm_tarball_integrity_mismatch',
  });
  for (const [status, headers] of [
    [401, {}],
    [302, {}],
    [503, { 'retry-after': '90' }],
  ] as const) {
    await assert.rejects(
      waitForConfiguredNpmRelease(args, config, undefined, {
        ...opts,
        send: async () => new Response(null, { status, headers }),
      }),
      { message: 'npm_registry_unavailable' },
    );
  }
});
