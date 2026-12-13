import assert from 'node:assert/strict';
import test from 'node:test';
import { bindRolloutObservation } from '../../src/release/rollout-observation.ts';

const expected = {
  tag: 'v1.0.0-rc.9',
  commitSha: 'a'.repeat(40),
  digest: 'sha256:' + 'b'.repeat(64),
  configDigest: 'sha256:' + 'c'.repeat(64),
  platform: 'linux/arm64',
  runId: 'runner-generated-1',
} as const;

const status = () => {
  const container = {
    containerId: 'd'.repeat(64),
    configDigest: expected.configDigest,
    platform: 'linux/arm64',
    startedAt: 100,
  };
  return {
    before: { ...container, observedAt: 200 },
    after: { ...container, observedAt: 300 },
    run: {
      id: expected.runId as string,
      containerId: container.containerId,
      startedAt: 210,
      finishedAt: 280,
      result: 'success',
      cleanup: 'success',
    },
  };
};

test('a fresh successful isolated E2E run binds one running platform image to its RC index', () => {
  assert.deepEqual(bindRolloutObservation(expected, status(), 301), {
    tag: expected.tag,
    commitSha: expected.commitSha,
    digest: expected.digest,
    runId: expected.runId,
    result: 'success',
  });
});

test('same tag or container ID cannot mask an image swap, restart, or wrong architecture', () => {
  const baseline = status();
  for (const change of [
    { containerId: 'e'.repeat(64) },
    { startedAt: 101 },
    { configDigest: expected.digest },
    { platform: 'linux/amd64' },
  ]) {
    assert.equal(bindRolloutObservation(expected, { ...baseline, after: { ...baseline.after, ...change } }, 301), null);
  }
  assert.equal(
    bindRolloutObservation(
      expected,
      { ...baseline, before: { ...baseline.before, configDigest: expected.digest } },
      301,
    ),
    null,
  );
});

test('replays, ambiguous timing, and failed cleanup never yield a release proof', () => {
  const baseline = status();
  for (const change of [
    { id: 'old-run' },
    { containerId: 'e'.repeat(64) },
    { startedAt: 199 },
    { finishedAt: 210 },
    { finishedAt: 301 },
    { result: 'failure' },
    { cleanup: 'failure' },
  ]) {
    assert.equal(bindRolloutObservation(expected, { ...baseline, run: { ...baseline.run, ...change } }, 301), null);
  }
  assert.equal(bindRolloutObservation(expected, baseline, 299), null);
  assert.equal(bindRolloutObservation(expected, baseline, 3_600_201), null);
});
