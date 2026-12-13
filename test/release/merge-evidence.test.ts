import assert from 'node:assert/strict';
import test from 'node:test';
import { assessReleaseMerge } from '../../src/release/merge-evidence.ts';
import { bindRolloutObservation } from '../../src/release/rollout-observation.ts';

const repository = 'example/project';
const headSha = 'a'.repeat(40);
const mergeSha = 'b'.repeat(40);
const pullRequest = 3;
const tag = 'v1.0.0-rc.9';

const policy = {
  repository,
  defaultBranch: 'master',
  tagPattern: 'v{version}',
  prerelease: 'rc',
  requiredChecks: [
    { source: 'forgejo-ci', name: 'test' },
    { source: 'github-image', name: 'Isolated Forgejo E2E (amd64)' },
    { source: 'github-image', name: 'Isolated Forgejo E2E (arm64)' },
  ],
};
const proposal = { repository, pullRequest, headSha, tag };
const merge = { repository, pullRequest, headSha, mergeSha, baseBranch: 'master', merged: true };
const approval = { ...proposal, mergeSha, confirmed: true };
const checks = policy.requiredChecks.map((key) => ({ ...key, commitSha: mergeSha, conclusion: 'success' }));

test('verifies a confirmed release on the exact merge commit with all required checks', () => {
  assert.deepEqual(assessReleaseMerge(policy, proposal, merge, checks, approval), {
    status: 'verified',
    repository,
    pullRequest,
    tag,
    commitSha: mergeSha,
  });
});

test('rejects a confirmed release when its PR, commit, tag or target branch changed', () => {
  for (const change of [
    { pullRequest: 4 },
    { headSha: mergeSha },
    { baseBranch: 'other' },
    { repository: 'other/repo' },
  ]) {
    assert.deepEqual(assessReleaseMerge(policy, proposal, { ...merge, ...change }, checks, approval), {
      status: 'blocked',
      reason: 'merge_not_verified',
    });
  }
  for (const change of [{ confirmed: false }, { mergeSha: headSha }, { tag: 'v1.0.0-rc.10' }]) {
    assert.deepEqual(assessReleaseMerge(policy, proposal, merge, checks, { ...approval, ...change }), {
      status: 'blocked',
      reason: 'release_not_confirmed',
    });
  }
});

test('does not interpret a stable version, wrong channel or zero ordinal as an RC', () => {
  for (const value of ['v1.0.0', 'v1.0.0-beta.9', 'v1.0.0-rc.0', 'v1.0.0-rc.09']) {
    assert.deepEqual(assessReleaseMerge(policy, { ...proposal, tag: value }, merge, checks, approval), {
      status: 'blocked',
      reason: 'invalid_release_candidate',
    });
  }
});

test('rejects missing, stale, skipped, duplicate or wrong-source required CI evidence', () => {
  const [first, ...rest] = checks;
  for (const evidence of [
    rest,
    [...rest, { ...first, commitSha: headSha }],
    [...rest, { ...first, conclusion: 'skipped' }],
    [...rest, { ...first, source: 'untrusted' }],
    [...checks, first],
  ]) {
    assert.deepEqual(assessReleaseMerge(policy, proposal, merge, evidence, approval), {
      status: 'blocked',
      reason: 'merge_ci_not_green',
    });
  }
});

test('stable promotion still requires exact merge CI and a verified RC from the same series and base tree', () => {
  const stable = { ...proposal, tag: 'v1.0.0' };
  const confirmation = { ...approval, tag: stable.tag };
  const expected = {
    tag: 'v1.0.0-rc.9',
    commitSha: 'c'.repeat(40),
    digest: 'sha256:' + 'd'.repeat(64),
    configDigest: 'sha256:' + 'f'.repeat(64),
    platform: 'linux/arm64',
    runId: 'live-e2e-fixture-1',
  } as const;
  const container = {
    containerId: 'container-one',
    startedAt: 100,
    configDigest: expected.configDigest,
    platform: expected.platform,
  };
  const observations = {
    before: { ...container, observedAt: 110 },
    after: { ...container, observedAt: 160 },
    run: {
      id: expected.runId,
      containerId: container.containerId,
      startedAt: 120,
      finishedAt: 150,
      result: 'success',
      cleanup: 'success',
    },
  };
  const postRolloutE2e = bindRolloutObservation(expected, observations, 161);
  assert.ok(postRolloutE2e);
  const rc = {
    repository,
    tag: expected.tag,
    commitSha: expected.commitSha,
    digest: expected.digest,
    sameBaseTree: true,
    verified: true,
    postRolloutE2e,
  };
  // Even a copy of the exact output fields is not a verified observation.
  assert.deepEqual(
    assessReleaseMerge(policy, stable, merge, checks, confirmation, {
      ...rc,
      postRolloutE2e: { ...postRolloutE2e },
    }),
    { status: 'blocked', reason: 'stable_post_rollout_e2e_missing' },
  );
  assert.equal(
    assessReleaseMerge(policy, stable, merge, checks, confirmation, {
      ...rc,
      postRolloutE2e: bindRolloutObservation({ ...expected, digest: 'sha256:' + 'e'.repeat(64) }, observations, 161),
    }).status,
    'blocked',
  );
  assert.deepEqual(
    assessReleaseMerge(policy, stable, merge, checks, confirmation, { ...rc, postRolloutE2e: undefined }),
    {
      status: 'blocked',
      reason: 'stable_post_rollout_e2e_missing',
    },
  );
  assert.equal(
    assessReleaseMerge(policy, stable, merge, checks, confirmation, {
      ...rc,
      postRolloutE2e: { ...rc.postRolloutE2e, result: 'failed' },
    }).status,
    'blocked',
  );
  assert.equal(
    assessReleaseMerge(policy, stable, merge, checks, confirmation, {
      ...rc,
      postRolloutE2e: { ...rc.postRolloutE2e, digest: 'sha256:' + 'e'.repeat(64) },
    }).status,
    'blocked',
  );
  assert.deepEqual(assessReleaseMerge(policy, stable, merge, checks, confirmation, rc), {
    status: 'verified',
    repository,
    pullRequest,
    tag: stable.tag,
    commitSha: mergeSha,
  });
  for (const change of [
    { verified: false },
    { sameBaseTree: false },
    { tag: 'v1.0.1-rc.9' },
    { repository: 'other/repo' },
    { digest: 'sha256:invalid' },
  ]) {
    assert.equal(
      assessReleaseMerge(policy, stable, merge, checks, confirmation, { ...rc, ...change }).status,
      'blocked',
    );
  }
  assert.equal(assessReleaseMerge(policy, stable, merge, [], confirmation, rc).status, 'blocked');
  assert.equal(
    assessReleaseMerge(policy, stable, merge, checks, { ...confirmation, confirmed: false }, rc).status,
    'blocked',
  );
});
