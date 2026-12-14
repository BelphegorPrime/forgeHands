import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { planNpmDeployment, proposeNpmDeploymentDraft } from '../../tools/npm-release-deployment.ts';
import { readNpmReleaseProof, verifyAndStoreNpmRelease } from '../../tools/npm-release-evidence.ts';
import { npmReleaseStatusJournal, runNpmPostPublication } from '../../tools/npm-release-stage.ts';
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

const binding = { repository: 'team/app', tag: 'v' + version, version, commitSha: 'b'.repeat(40), integrity };

test('npm proof survives a fresh read, is repeatable, and is tied to exactly one tagged commit', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fh-npm-proof-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let tagged = binding.commitSha;
  const tag = {
    observe: async (repository: string, name: string) => {
      assert.equal(repository, binding.repository);
      assert.equal(name, binding.tag);
      return { kind: 'present', commitSha: tagged } as const;
    },
  };
  const proof = await verifyAndStoreNpmRelease(directory, config, binding, tag, { send: fixture().send });
  assert.equal(proof.commitSha, binding.commitSha);
  assert.equal(proof.integrity, integrity);
  assert.equal(proof.package, name);
  assert.deepEqual(await readNpmReleaseProof(directory, config, binding, tag), proof);
  assert.deepEqual(await verifyAndStoreNpmRelease(directory, config, binding, tag, { send: fixture().send }), proof);
  assert.equal((await readdir(directory)).length, 1);

  tagged = 'c'.repeat(40);
  assert.equal(await readNpmReleaseProof(directory, config, binding, tag), null);
  const moved = { ...binding, commitSha: tagged };
  await assert.rejects(verifyAndStoreNpmRelease(directory, config, moved, tag, { send: fixture().send }), {
    message: 'npm_artifact_proof_conflict',
  });
  assert.equal(await readNpmReleaseProof(directory, config, moved, tag), null);
  tagged = binding.commitSha;
  assert.deepEqual(await readNpmReleaseProof(directory, config, binding, tag), proof);
});

test('missing or moved tag and mismatched archive leave no durable npm proof', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fh-npm-proof-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = fixture();
  const absent = { observe: async () => ({ kind: 'absent' }) as const };
  await assert.rejects(verifyAndStoreNpmRelease(directory, config, binding, absent, { send: first.send }), {
    message: 'npm_release_tag_not_confirmed',
  });
  assert.deepEqual(first.requests, []);

  let reads = 0;
  const moved = {
    observe: async () => ({ kind: 'present', commitSha: ++reads === 1 ? binding.commitSha : 'c'.repeat(40) }) as const,
  };
  await assert.rejects(verifyAndStoreNpmRelease(directory, config, binding, moved, { send: fixture().send }), {
    message: 'npm_release_tag_not_confirmed',
  });
  const stable = { observe: async () => ({ kind: 'present', commitSha: binding.commitSha }) as const };
  await assert.rejects(
    verifyAndStoreNpmRelease(directory, config, binding, stable, { send: fixture(valid, 'wrong').send }),
    {
      message: 'npm_tarball_integrity_mismatch',
    },
  );
  assert.deepEqual(await readdir(directory), []);
});

test('npm proof persistence refuses an invalid release binding or a non-private directory before network reads', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fh-npm-proof-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const never = {
    observe: async () => {
      assert.fail('must not inspect any tag');
    },
  };
  const first = fixture();
  await assert.rejects(
    verifyAndStoreNpmRelease(directory, config, { ...binding, tag: 'v0.0.1' }, never, { send: first.send }),
    { message: 'invalid_npm_release_binding' },
  );
  await assert.rejects(verifyAndStoreNpmRelease('.', config, binding, never, { send: first.send }), {
    message: 'invalid_npm_proof_directory',
  });
  assert.deepEqual(first.requests, []);
});

test('the verified npm proof can prepare one immutable deployment diff, not publish or deploy', async (t) => {
  const proofDirectory = await mkdtemp(join(tmpdir(), 'fh-npm-deployment-'));
  t.after(() => rm(proofDirectory, { recursive: true, force: true }));
  const settings = JSON.parse(config);
  settings['team/app'].deployment = {
    repository: 'team/infra',
    file: 'deploy/app.env',
    pin_pattern: 'APP_VERSION={version}',
  };
  const input = { proofDirectory, config: JSON.stringify(settings), binding, enabled: true };
  let reads = 0;
  let tagged = binding.commitSha;
  let content = 'OTHER_VERSION=1.0.0\r\nAPP_VERSION=2.1.0-rc.1\r\n';
  const baseCommit = 'a'.repeat(40);
  const tag = { observe: async () => ({ kind: 'present', commitSha: tagged }) as const };
  const readSnapshot = async (repo: string, file: string) => {
    reads++;
    assert.equal(repo, 'team/infra');
    assert.equal(file, 'deploy/app.env');
    return { commit: baseCommit, mode: '100644', content };
  };
  assert.deepEqual(await planNpmDeployment({ ...input, enabled: false }, tag, readSnapshot), { status: 'disabled' });
  assert.deepEqual(await planNpmDeployment(input, tag, readSnapshot), {
    status: 'blocked',
    reason: 'npm_release_proof_missing',
  });
  assert.equal(reads, 0);
  await verifyAndStoreNpmRelease(proofDirectory, input.config, binding, tag, { send: fixture().send });
  const result = await planNpmDeployment(input, tag, readSnapshot);
  assert.equal(result.status, 'planned');
  if (result.status !== 'planned') assert.fail();
  assert.equal(result.baseCommit, baseCommit);
  assert.equal(result.content, 'OTHER_VERSION=1.0.0\r\nAPP_VERSION=' + version + '\r\n');
  assert.equal(result.release.integrity, integrity);
  assert.equal(result.release.commitSha, binding.commitSha);
  for (const [file, reason] of [
    ['APP_VERSION=2.1.0\n', 'npm_deployment_downgrade'],
    ['APP_VERSION=1.0.0\nAPP_VERSION=2.0.0\n', 'npm_deployment_pin_missing_or_ambiguous'],
    ['APP_VERSION=latest\n', 'invalid_npm_deployment_pin'],
    ['TEST="before\nAPP_VERSION=1.0.0\n"\n', 'unsupported_npm_deployment_file'],
  ]) {
    content = file;
    assert.deepEqual(await planNpmDeployment(input, tag, readSnapshot), { status: 'blocked', reason });
  }
  content = 'APP_VERSION=' + version + '\n';
  assert.deepEqual(await planNpmDeployment(input, tag, readSnapshot), { status: 'already_pinned', version });
  content = 'APP_VERSION=2.0.0\n';
  assert.deepEqual(
    await planNpmDeployment(input, tag, async (repo, file) => {
      tagged = 'd'.repeat(40);
      return readSnapshot(repo, file);
    }),
    { status: 'blocked', reason: 'npm_release_proof_changed' },
  );
});

test('npm deployment drafts need separate approval, have one exact diff and are idempotent', async (t) => {
  const proofDirectory = await mkdtemp(join(tmpdir(), 'fh-npm-draft-'));
  t.after(() => rm(proofDirectory, { recursive: true, force: true }));
  const settings = JSON.parse(config);
  const file = 'deploy/app.env';
  const base = 'main';
  const repository = 'team/infra';
  settings['team/app'].deployment = { repository, file, pin_pattern: 'APP_VERSION={version}' };
  const input = {
    proofDirectory,
    config: JSON.stringify(settings),
    binding,
    enabled: true,
    source: { issue: 27, changelogLine: 3 },
  };
  const source = 'a'.repeat(40);
  const sha = 'd'.repeat(40);
  let liveTag = binding.commitSha;
  const tag = { observe: async () => ({ kind: 'present', commitSha: liveTag }) as const };
  await verifyAndStoreNpmRelease(proofDirectory, input.config, binding, tag, { send: fixture().send });
  let writes = 0;
  let branch: { sha: string; parent: string; changes: { path: string; mode: string; content: string }[] } | null = null;
  let pull: { head: string; base: string; title: string; body: string } | null = null;
  const forge = {
    repository,
    readTip: async () => source,
    readFile: async () => ({ mode: '100644', content: 'APP_VERSION=2.0.0\n' }),
    inspectBranch: async () => branch,
    findPulls: async () => (pull ? [{ ...pull, repository, number: 7, headSha: sha, open: true, draft: true }] : []),
    createBranch: async (_ref: string, parent: string, path: string, content: string) => {
      writes++;
      assert.equal(path, file);
      assert.equal(content, 'APP_VERSION=' + version + '\n');
      branch = { sha, parent, changes: [{ path, mode: '100644', content }] };
    },
    createDraft: async (pr: { head: string; base: string; title: string; body: string }) => {
      writes++;
      assert.match(pr.body, new RegExp(binding.commitSha));
      assert.ok(pr.body.includes(integrity));
      assert.ok(pr.body.includes('/issues/27'));
      assert.ok(pr.body.includes('/src/commit/' + binding.commitSha + '/CHANGELOG.md#L3'));
      pull = pr;
      throw new Error('test: lost response after draft creation');
    },
  };
  assert.deepEqual(await proposeNpmDeploymentDraft(input, { forge, base }, tag, async () => false), {
    status: 'blocked',
    reason: 'npm_deployment_not_approved',
  });
  assert.equal(writes, 0);
  let checks = 0;
  assert.deepEqual(await proposeNpmDeploymentDraft(input, { forge, base }, tag, async () => ++checks < 3), {
    status: 'blocked',
    reason: 'deployment_authorization_changed',
  });
  assert.equal(writes, 0);
  const approval = async (value: typeof binding, destination: { repository: string; base: string; file: string }) => {
    assert.deepEqual(value, binding);
    assert.deepEqual(destination, { base, file, repository });
    return true;
  };
  const first = await proposeNpmDeploymentDraft(input, { forge, base }, tag, approval);
  assert.equal(first.status, 'already_open');
  assert.equal(writes, 2);
  assert.deepEqual(await proposeNpmDeploymentDraft(input, { forge, base }, tag, approval), first);
  assert.equal(writes, 2);
  liveTag = 'e'.repeat(40);
  assert.equal((await proposeNpmDeploymentDraft(input, { forge, base }, tag, approval)).status, 'blocked');
  assert.equal(writes, 2);
});

test('protected npm stage reports bounded failures and requires persisted verification and separate draft approval', async (t) => {
  const proofDirectory = await mkdtemp(join(tmpdir(), 'fh-npm-stage-'));
  t.after(() => rm(proofDirectory, { recursive: true, force: true }));
  const input = { proofDirectory, config, binding, enabled: true, deployment: { base: 'main', token: 'fixture' } };
  const phases: string[] = [];
  let approved = false;
  let deployApproved = false;
  const fixtureRun = fixture();
  const runtime: Parameters<typeof runNpmPostPublication>[1] = {
    confirmPublication: async (target) => {
      assert.deepEqual(target, binding);
      return approved;
    },
    confirmDeployment: async () => deployApproved,
    recordStatus: async (target, outcome) => {
      assert.deepEqual(target, binding);
      phases.push(outcome.phase + ':' + outcome.status);
    },
    tag: { observe: async () => ({ kind: 'present', commitSha: binding.commitSha }) as const },
    verification: { send: fixtureRun.send },
    propose: async (inbound, _target, _tag, mayCreate) => {
      assert.deepEqual(inbound.binding, binding);
      assert.equal(phases.at(-1), 'artifact:verified');
      if (!(await mayCreate(binding, { repository: 'team/infra', base: 'main', file: 'app.env' })))
        return { status: 'blocked', reason: 'npm_deployment_not_approved' };
      return { status: 'opened', pullRequest: 12, branch: 'fixture' };
    },
  };
  assert.deepEqual(await runNpmPostPublication({ ...input, enabled: false }, runtime), { status: 'disabled' });
  assert.deepEqual(await runNpmPostPublication(input, runtime), {
    phase: 'artifact',
    status: 'blocked',
    reason: 'npm_publication_not_confirmed',
  });
  assert.deepEqual(fixtureRun.requests, []);
  approved = true;
  const badRegistry = {
    ...runtime,
    verification: { send: fixture(valid, 'wrong bytes').send },
    propose: async () => assert.fail('damaged artifact cannot reach deployment'),
  };
  assert.deepEqual(await runNpmPostPublication(input, badRegistry), {
    phase: 'artifact',
    status: 'blocked',
    reason: 'npm_tarball_integrity_mismatch',
  });
  const badStore = {
    ...runtime,
    recordStatus: async () => {
      throw new Error('test: storage unavailable');
    },
    propose: async () => assert.fail('cannot proceed without durable artifact status'),
  };
  assert.deepEqual(await runNpmPostPublication(input, badStore), {
    status: 'blocked',
    reason: 'npm_status_write_unconfirmed',
  });
  assert.deepEqual(await runNpmPostPublication(input, runtime), {
    phase: 'deployment',
    status: 'blocked',
    reason: 'npm_deployment_not_approved',
  });
  deployApproved = true;
  assert.deepEqual(await runNpmPostPublication(input, runtime), {
    phase: 'deployment',
    status: 'opened',
    pullRequest: 12,
  });
  assert.equal(fixtureRun.requests.length, 2, 'repeat attempts reuse the exact durable proof');
  assert.deepEqual(phases, [
    'artifact:blocked',
    'artifact:blocked',
    'artifact:verified',
    'deployment:blocked',
    'artifact:verified',
    'deployment:opened',
  ]);
});

test('npm workflow status persists per release without storing credentials or config', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fh-npm-status-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await npmReleaseStatusJournal(directory)(binding, { phase: 'artifact', status: 'verified' });
  await npmReleaseStatusJournal(directory)(binding, { phase: 'deployment', status: 'opened', pullRequest: 12 });
  const files = await readdir(directory);
  assert.equal(files.length, 2);
  assert.equal(files[0].split('.')[0], files[1].split('.')[0]);
  const phases = [];
  for (const file of files) {
    const path = join(directory, file);
    const raw = await readFile(path, 'utf8');
    assert.equal(raw.includes(binding.integrity), false);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    phases.push(JSON.parse(raw).phase);
  }
  assert.deepEqual(phases.sort(), ['artifact', 'deployment']);
  await assert.rejects(npmReleaseStatusJournal('.')(binding, { phase: 'artifact', status: 'verified' }), {
    message: 'npm_status_directory_invalid',
  });
});
