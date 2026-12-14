import assert from 'node:assert/strict';
import test from 'node:test';
import { hotfixForgeOn } from '../../helpers/hotfix-forge.ts';
import { readNativeHotfixStage } from '../../../src/release/hotfix/stage-native.ts';
import { encodeHotfixStageDispatch } from '../../../src/release/hotfix/stage-receipt.ts';

const master = 'a'.repeat(40);
const head = 'b'.repeat(40);
const base = 'c'.repeat(40);
const repo = { id: 8, full_name: 'marcel/forgeHands' };
const actor = { id: 10, login: 'stage-bot' };
const receipt = {
  kind: 'forgehands-hotfix-stage' as const,
  version: 1 as const,
  binding: {
    origin: 'https://forge.example',
    repository: 'marcel/forgehands',
    issue: 16,
    commentId: 99,
    authorizedBy: 'marcel',
    branch: 'release/1.2',
    baseSha: base,
    baseTag: 'v1.2.3',
    nextVersion: '1.2.4',
  },
  pullNumber: 1168,
  publishedBaseSha: base,
  fixSha: 'd'.repeat(40),
  reviewedSha: head,
};
const inputs = encodeHotfixStageDispatch(receipt)!;
const expected = {
  repository: 'marcel/forgehands',
  runId: '43',
  pullNumber: 1168,
  reviewedSha: head,
  stageService: actor.login,
  trustedWorkflowCommit: (sha: string) => sha === master,
};
const now = () => Date.parse('2026-12-13T04:20:00Z');
const run = {
  id: 43,
  workflow_id: 'hotfix-stage-anchor.yaml',
  event: 'workflow_dispatch',
  trigger_event: 'workflow_dispatch',
  prettyref: 'master',
  commit_sha: master,
  is_ref_deleted: false,
  is_fork_pull_request: false,
  status: 'success',
  title: 'ForgeHands hotfix stage ' + inputs.receipt_digest,
  event_payload: JSON.stringify({ inputs, sender: actor, repository: repo }),
  repository: repo,
  trigger_user: actor,
  created: '2026-12-13T04:15:00Z',
  stopped: '2026-12-13T04:16:00Z',
  updated: '2026-12-13T04:16:01Z',
};
const job = {
  id: 7,
  repo_id: 8,
  run_id: 43,
  handle: 'attest',
  name: 'Verify the staged hotfix',
  attempt: 1,
  status: 'success',
};

function fixture(changes: Record<string, unknown> = {}, jobChanges: Record<string, unknown> = {}, rerun = false) {
  let reads = 0;
  let jobReads = 0;
  const send: typeof fetch = async (target, options) => {
    const url = new URL(String(target));
    assert.equal(url.origin, 'https://git.szb.marcel.codes');
    assert.equal(options?.method, 'GET');
    assert.equal(options?.redirect, 'error');
    if (url.pathname === '/api/v1/repos/marcel/forgehands/actions/runs/43/jobs') {
      jobReads++;
      return Response.json([{ ...job, ...jobChanges }]);
    }
    assert.equal(url.pathname, '/api/v1/repos/marcel/forgehands/actions/runs/43');
    reads++;
    return Response.json({ ...run, ...changes, ...(rerun && reads === 2 ? { status: 'running' } : {}) });
  };
  return { send, calls: () => [reads, jobReads] };
}

test('reconstruct the minimal stage receipt from exact successful native Forgejo job', async () => {
  const api = fixture();
  assert.deepEqual(await readNativeHotfixStage(expected, hotfixForgeOn(api.send), now), {
    receipt,
    completionTime: Date.parse(run.stopped),
  });
  assert.deepEqual(api.calls(), [2, 1]);
});

test('reject untrusted runs, different staged heads, mismatched digest and stale proof', async () => {
  for (const change of [
    { trigger_user: { id: actor.id, login: 'operator' } },
    { commit_sha: head },
    { is_fork_pull_request: true },
    { repository: { id: 8, full_name: 'unrelated/forgehands' } },
    { status: 'skipped' },
    {
      event_payload: JSON.stringify({ inputs: { ...inputs, receipt_digest: master }, sender: actor, repository: repo }),
    },
    { event_payload: JSON.stringify({ inputs, sender: { ...actor, id: 123 }, repository: repo }) },
    { created: '2026-12-01T04:15:00Z', stopped: '2026-12-01T04:16:00Z', updated: '2026-12-01T04:16:01Z' },
  ]) {
    const api = fixture(change);
    assert.equal(await readNativeHotfixStage(expected, hotfixForgeOn(api.send), now), null);
    assert.deepEqual(api.calls(), [1, 0]);
  }
  const api = fixture();
  assert.equal(await readNativeHotfixStage({ ...expected, reviewedSha: base }, hotfixForgeOn(api.send), now), null);
});

test('reject a wrong job or concurrent rerun after reading its success', async () => {
  for (const api of [fixture({}, { attempt: 2 }), fixture({}, { run_id: 21 }), fixture({}, {}, true)]) {
    assert.equal(await readNativeHotfixStage(expected, hotfixForgeOn(api.send), now), null);
  }
});
