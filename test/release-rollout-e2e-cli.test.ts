import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { collectRcSuite, inspectRcRolloutE2e, runRcRolloutE2e } from '../tools/rc-rollout-e2e.ts';

const id = {
  containerId: 'a'.repeat(64),
  repository: 'test/isolated',
  runId: 'fixture-run',
  version: '1.0.0-rc.9',
};
const scenarioNames = ['normal-delivery', 'revert-on-red'];
const at = (time: number) => new Date(time).toISOString();
const start = 1_000;
const running = { trigger: 'manual', since: at(start) };
const results = scenarioNames.map((scenario) => ({ scenario, at: at(1_100), ok: true, cleanup: 'ok' }));
const last = { version: id.version, at: at(1_200), trigger: 'manual', error: null, results };
const response = (active: unknown, outcome: unknown, repository = id.repository) => ({
  status: 200,
  e2e: { version: id.version, scenarios: scenarioNames, repository, running: active, last: outcome },
});
const accepted = { status: 202, scenarios: scenarioNames };
const older = { ...last, at: at(start - 100) };

async function collect(replies: unknown[], now = [start - 1, start + 1, 1_300]) {
  const calls: string[] = [];
  const observed = await collectRcSuite(
    async (method) => {
      calls.push(method);
      assert.ok(replies.length, 'unexpected extra request');
      return replies.shift();
    },
    id,
    async () => {},
    () => {
      assert.ok(now.length);
      return now.shift()!;
    },
  );
  return { observed, calls };
}

test('operator E2E uses one POST and follows a fresh running and completed suite', async () => {
  const out = await collect([response(null, older), accepted, response(running, older), response(null, last)]);
  assert.deepEqual(out.calls, ['GET', 'POST', 'GET', 'GET']);
  assert.deepEqual(out.observed, {
    id: id.runId,
    containerId: id.containerId,
    startedAt: start,
    finishedAt: 1_200,
    error: null,
    results,
  });
});

test('operator E2E refuses a wrong repository, another active run or a rejected POST', async () => {
  for (const replies of [
    [response(null, older, 'prod/real-work')],
    [response(running, older)],
    [response(null, older), { status: 409 }],
    [response(null, older), { status: 202, scenarios: ['normal-delivery'] }],
  ])
    await assert.rejects(collect(replies), /rc_e2e_unverified/);
});

test('operator E2E rejects an unobserved, stale, replaced or unattributable run', async () => {
  for (const replies of [
    [response(null, older), accepted, response(null, last)],
    [response(null, older), accepted, response({ ...running, since: at(500) }, older)],
    [response(null, older), accepted, response(running, older), response(null, older)],
    [response(null, older), accepted, response(running, older), response(null, { ...last, trigger: 'start' })],
    [
      response(null, older),
      accepted,
      response(running, older),
      response(null, { ...last, results: [{ ...results[0], at: at(300) }] }),
    ],
  ])
    await assert.rejects(collect(replies), /rc_e2e_unverified/);
});

test('CLI requires explicit isolation and a full Docker container ID before accessing host or registry', async () => {
  for (const args of [
    [
      '--isolated-test-container',
      'prod',
      id.repository,
      'v1.0.0-rc.9',
      'b'.repeat(40),
      'sha256:' + 'c'.repeat(64),
      'amd64',
    ],
    [
      '--not-isolated',
      id.containerId,
      id.repository,
      'v1.0.0-rc.9',
      'b'.repeat(40),
      'sha256:' + 'c'.repeat(64),
      'amd64',
    ],
  ]) {
    let calls = 0;
    const forbidden = async () => {
      calls++;
      throw Error('unexpected I/O');
    };
    await assert.rejects(runRcRolloutE2e(args, forbidden, forbidden), /rc_e2e_unverified/);
    assert.equal(calls, 0);
  }
});

test('operator entry point reports a fresh failed scenario but never attributes a restart to the RC', async () => {
  const sha = 'b'.repeat(40);
  const tag = 'v' + id.version;
  const image = 'ghcr.io/belphegorprime/forgehands';
  const baseTime = 5000;
  const bodies = new Map<string, () => Response>();
  const entries = [];
  let configDigest = '';
  for (const architecture of ['amd64', 'arm64']) {
    const config = JSON.stringify({
      architecture,
      os: 'linux',
      config: { Labels: { 'org.opencontainers.image.revision': sha, 'org.opencontainers.image.version': id.version } },
    });
    const blob = 'sha256:' + createHash('sha256').update(config).digest('hex');
    if (architecture === 'amd64') configDigest = blob;
    const manifest = JSON.stringify({ config: { digest: blob } });
    const digest = 'sha256:' + createHash('sha256').update(manifest).digest('hex');
    entries.push({ digest, platform: { architecture, os: 'linux' } });
    bodies.set('/blobs/' + blob, () => new Response(config));
    bodies.set('/manifests/' + digest, () => new Response(manifest));
  }
  const index = JSON.stringify({ manifests: entries });
  const imageDigest = 'sha256:' + createHash('sha256').update(index).digest('hex');
  bodies.set(
    '/manifests/' + id.version,
    () => new Response(index, { headers: { 'docker-content-digest': imageDigest } }),
  );
  const send: typeof fetch = async (target) => {
    const url = new URL(String(target));
    assert.equal(url.origin, 'https://ghcr.io');
    if (url.pathname === '/token') return Response.json({ token: 'fixture' });
    const reply = bodies.get(url.pathname.replace('/v2/belphegorprime/forgehands', ''));
    assert.ok(reply);
    return reply();
  };
  for (const restart of [false, true]) {
    const calls: string[] = [];
    let now = baseTime;
    let reads = 0;
    let gets = 0;
    const outcome = await inspectRcRolloutE2e(
      ['--isolated-test-container', id.containerId, id.repository, tag, sha, imageDigest, 'amd64'],
      async (args) => {
        if (args[0] === 'inspect') {
          reads++;
          calls.push('inspect');
          assert.equal(args.at(-1), id.containerId);
          return {
            Id: id.containerId,
            Platform: 'linux',
            Image: configDigest,
            Config: { Image: image + '@' + imageDigest },
            State: {
              Running: true,
              Restarting: false,
              Paused: false,
              StartedAt: at(restart && reads === 2 ? 200 : 100),
            },
          };
        }
        assert.equal(args[1], id.containerId);
        assert.equal(args.at(-1), id.repository);
        const method = args.at(-2);
        calls.push(String(method));
        if (method === 'POST') return accepted;
        assert.equal(method, 'GET');
        gets++;
        if (gets === 1) return response(null, null);
        if (gets === 2) {
          now = baseTime + 10;
          return response({ trigger: 'manual', since: at(baseTime + 1) }, null);
        }
        now = baseTime + 30;
        return response(null, {
          ...last,
          at: at(baseTime + 25),
          results: [
            { ...results[0], at: at(baseTime + 21), ok: false, reason: 'sensitive fixture diagnostic' },
            { ...results[1], at: at(baseTime + 22) },
          ],
        });
      },
      send,
      { now: () => now, wait: async () => {} },
    );
    assert.deepEqual(calls, ['inspect', 'GET', 'POST', 'GET', 'GET', 'inspect']);
    if (restart) {
      assert.deepEqual(outcome, { status: 'unverified' });
    } else {
      assert.equal(outcome.status, 'failed');
      if (outcome.status !== 'failed') assert.fail();
      assert.deepEqual(outcome.failures, [{ scenario: 'normal-delivery', reason: 'scenario_failed' }]);
      assert.equal(outcome.digest, imageDigest);
      assert.equal(outcome.commitSha, sha);
      assert.ok(!JSON.stringify(outcome).includes('sensitive fixture diagnostic'));
    }
  }
});
