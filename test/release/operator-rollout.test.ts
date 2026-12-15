import assert from 'node:assert/strict';
import test from 'node:test';
import { readOperatorRolloutConfirmation } from '../../src/release/operator-rollout.ts';

const commit = 'a'.repeat(40);
const candidate = {
  repository: 'owner/forgehands',
  tag: 'v1.0.0-rc.1',
  commitSha: commit,
  digest: 'sha256:' + 'b'.repeat(64),
};
const input = {
  ...candidate,
  api: new URL('/api/v1/repos/owner/forgehands/', 'https://forge.example'),
  forgeOrigin: 'https://forge.example',
  token: 'token',
  runId: '7',
  operator: 'operator',
  workflowSha: commit,
};

test('an operator confirmation is read only from the configured forge, before any request is sent', async () => {
  let sent = 0;
  const send = async () => {
    sent += 1;
    return new Response('{}', { status: 200 });
  };
  const elsewhere = { ...input, api: new URL('/api/v1/repos/owner/forgehands/', 'https://other.example') };
  assert.equal(await readOperatorRolloutConfirmation(elsewhere, send), null);
  assert.equal(await readOperatorRolloutConfirmation({ ...input, forgeOrigin: 'https://other.example' }, send), null);
  assert.equal(sent, 0);
});
