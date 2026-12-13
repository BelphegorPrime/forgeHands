import assert from 'node:assert/strict';
import test from 'node:test';
import { replaceDeploymentPin } from '../../src/release/deployment-pin.ts';

const image = 'ghcr.io/belphegorprime/forgehands';
const old = image + ':1.0.0-rc.9';
const digest = 'sha256:' + 'b'.repeat(64);
const pin = { image, digest, previousPin: old };
const original = 'services:\r\n  app:\r\n    image: "' + old + '" # keep\r\n    user: node\r\n';

test('a deployment proposal replaces just the configured image pin with the verified immutable digest', () => {
  const plan = replaceDeploymentPin(original, pin);
  assert.deepEqual(plan, {
    status: 'planned',
    target: image + '@' + digest,
    file: original.replace(old, image + '@' + digest),
  });
  if (plan.status !== 'planned') assert.fail();
  assert.deepEqual(replaceDeploymentPin(plan.file, pin), { status: 'already_pinned', target: image + '@' + digest });
});

test('wrong image, unverified digest, ambiguous pin or missing match cannot produce a deployment change', () => {
  for (const [content, policy] of [
    [original, { ...pin, digest: 'sha256:wrong' }],
    [original, { ...pin, previousPin: 'ghcr.io/other/image:1.0.0' }],
    [original + '  another:\r\n    image: ' + old + '\r\n', pin],
    [original.replace(old, image + ':other'), pin],
  ] as const) {
    assert.equal(replaceDeploymentPin(content, policy).status, 'blocked');
  }
});
