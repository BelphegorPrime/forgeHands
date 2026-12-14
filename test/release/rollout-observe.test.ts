import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { isBoundRolloutObservation } from '../../src/release/rollout-observation.ts';
import { inspectDeployedRcOutcome, observeDeployedRc } from '../../tools/rc-rollout-observe.ts';

const tag = 'v1.2.3-rc.2';
const commitSha = 'a'.repeat(40);
const image = 'ghcr.io/belphegorprime/forgehands';
const id = 'b'.repeat(64);
const now = Date.parse('2026-12-01T10:00:00Z');
const hash = (body: string) => 'sha256:' + createHash('sha256').update(body).digest('hex');

function fixture(
  mode?:
    | 'old'
    | 'restart'
    | 'wrong-platform'
    | 'cleanup-failed'
    | 'duplicate'
    | 'tag-only'
    | 'paused'
    | 'scenario-failed'
    | 'failure-and-restart'
    | 'inconclusive',
) {
  const values = new Map<string, () => Response>();
  const entries = [];
  const configs: string[] = [];
  for (const architecture of ['amd64', 'arm64']) {
    const config = JSON.stringify({
      architecture,
      os: 'linux',
      config: {
        Labels: { 'org.opencontainers.image.revision': commitSha, 'org.opencontainers.image.version': tag.slice(1) },
      },
    });
    const blob = hash(config);
    configs.push(blob);
    values.set('/blobs/' + blob, () => new Response(config));
    const manifest = JSON.stringify({ config: { digest: blob } });
    const ref = hash(manifest);
    values.set('/manifests/' + ref, () => new Response(manifest));
    entries.push({ digest: ref, platform: { architecture, os: 'linux' } });
  }
  const index = JSON.stringify({ manifests: entries });
  const digest = hash(index);
  values.set('/manifests/' + tag.slice(1), () => new Response(index, { headers: { 'docker-content-digest': digest } }));
  const send: typeof fetch = async (target) => {
    const url = new URL(String(target));
    assert.equal(url.origin, 'https://ghcr.io');
    if (url.pathname === '/token') return Response.json({ token: 'fixture' });
    const response = values.get(url.pathname.replace('/v2/belphegorprime/forgehands', ''));
    assert.ok(response);
    return response();
  };
  let reads = 0;
  let runs = 0;
  let observed = now;
  const host = {
    async inspect() {
      reads++;
      return {
        Id: id,
        Config: { Image: mode === 'tag-only' ? image + ':' + tag : image + '@' + digest },
        State: {
          Running: true,
          Paused: mode === 'paused',
          Restarting: false,
          StartedAt: new Date(
            now - (reads === 2 && (mode === 'restart' || mode === 'failure-and-restart') ? 100 : 1000),
          ).toISOString(),
        },
        Platform: 'linux',
        Image: mode === 'wrong-platform' ? configs[0] : configs[1],
      };
    },
    async runSuite(target: { containerId: string; runId: string; signal: AbortSignal }) {
      runs++;
      assert.equal(target.containerId, id);
      assert.equal(target.runId, 'runner-generated-id');
      assert.equal(target.signal.aborted, false);
      observed += 10;
      return {
        containerId: target.containerId,
        id: mode === 'old' ? 'previous-run' : target.runId,
        startedAt: now + 1,
        finishedAt: now + 8,
        error: null,
        results: [
          {
            scenario: 'delivery',
            ok: mode === 'inconclusive' ? null : mode !== 'scenario-failed' && mode !== 'failure-and-restart',
            cleanup: mode === 'cleanup-failed' ? 'failed' : 'ok',
            reason: 'sensitive fixture detail must not be reported',
          },
          { scenario: mode === 'duplicate' ? 'delivery' : 'revert', ok: true, cleanup: 'ok' },
        ],
      };
    },
  };
  const input = { tag, commitSha, digest, architecture: 'arm64', scenarios: ['delivery', 'revert'] } as const;
  const deps = { send, now: () => observed, newRunId: () => 'runner-generated-id' };
  return { input, host, deps, counts: () => [reads, runs] };
}

test('trusted rollout observation resolves registry digests independently and binds a fresh full E2E result to one immutable instance', async () => {
  const { input, host, deps, counts } = fixture();
  const proof = await observeDeployedRc(input, host, deps);
  assert.deepEqual(proof, { tag, commitSha, digest: input.digest, runId: 'runner-generated-id', result: 'success' });
  assert.equal(Object.isFrozen(proof), true);
  assert.equal(isBoundRolloutObservation(proof), true);
  assert.equal(isBoundRolloutObservation(JSON.parse(JSON.stringify(proof))), false);
  assert.deepEqual(counts(), [2, 1]);
});

test('wrong immutable index, platform config or running state cannot start the suite', async () => {
  for (const mode of ['wrong-platform', 'tag-only', 'paused'] as const) {
    const { input, host, deps, counts } = fixture(mode);
    assert.equal(await observeDeployedRc(input, host, deps), null);
    assert.deepEqual(counts(), [1, 0]);
  }
  const { input, host, deps, counts } = fixture();
  assert.equal(await observeDeployedRc({ ...input, digest: 'sha256:' + '3'.repeat(64) }, host, deps), null);
  assert.deepEqual(counts(), [0, 0]);
});

test('no proof is issued for a restart, stale remote result, duplicate scenario or incomplete cleanup', async () => {
  for (const mode of ['old', 'restart', 'cleanup-failed', 'duplicate'] as const) {
    const { input, host, deps } = fixture(mode);
    assert.equal(await observeDeployedRc(input, host, deps), null);
  }
});

test('verified failures identify only the failed scenario or cleanup and cannot satisfy stable gating', async () => {
  for (const [mode, reason] of [
    ['scenario-failed', 'scenario_failed'],
    ['cleanup-failed', 'cleanup_failed'],
  ] as const) {
    const { input, host, deps, counts } = fixture(mode);
    const outcome = await inspectDeployedRcOutcome(input, host, deps);
    assert.deepEqual(outcome, {
      status: 'failed',
      tag,
      commitSha,
      digest: input.digest,
      runId: 'runner-generated-id',
      failures: [{ scenario: 'delivery', reason }],
    });
    assert.equal(isBoundRolloutObservation(outcome), false);
    assert.deepEqual(counts(), [2, 1]);
  }
});

test('restart during a failed suite, inconclusive scenarios and stale runs are not attributed to the RC', async () => {
  for (const mode of ['failure-and-restart', 'inconclusive', 'old', 'duplicate'] as const) {
    const { input, host, deps } = fixture(mode);
    assert.deepEqual(await inspectDeployedRcOutcome(input, host, deps), { status: 'unverified' });
  }
});
