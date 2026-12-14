import assert from 'node:assert/strict';
import { hotfixForgeOn } from '../../helpers/hotfix-forge.ts';
import { test } from 'node:test';
import { hotfixApprovalTitle, readHotfixOperatorApproval } from '../../../src/release/hotfix/operator-approval.ts';

const workflowSha = 'a'.repeat(40);
const binding = {
  origin: 'https://forge.example',
  repository: 'marcel/forgehands',
  issue: 16,
  commentId: 100,
  authorizedBy: 'marcel',
  branch: 'release/1.2',
  baseSha: 'b'.repeat(40),
  baseTag: 'v1.2.3',
  nextVersion: '1.2.4',
};
const input = {
  enabled: true,
  binding,
  operator: 'marcel',
  runId: '44',
  workflowSha,
  pullNumber: 1168,
  fixSha: 'c'.repeat(40),
  publishedBaseSha: 'd'.repeat(40),
  headSha: 'e'.repeat(40),
  mergeSha: 'f'.repeat(40),
  tag: 'v1.2.4',
};
const now = () => Date.parse('2026-12-13T04:20:00Z');
const run = {
  id: 44,
  repository: { id: 3, full_name: 'marcel/forgeHands' },
  trigger_user: { id: 2, login: 'marcel' },
  workflow_id: 'hotfix-publish.yaml',
  event: 'workflow_dispatch',
  trigger_event: 'workflow_dispatch',
  prettyref: 'master',
  commit_sha: workflowSha,
  is_ref_deleted: false,
  is_fork_pull_request: false,
  status: 'running',
  title: hotfixApprovalTitle(input),
  event_payload: JSON.stringify({
    inputs: {
      pull_request: '1168',
      reviewed_sha: input.headSha,
      merge_sha: input.mergeSha,
      confirm_tag: input.tag,
      confirm_publish: 'true',
    },
  }),
  created: '2026-12-13T04:18:00Z',
  updated: '2026-12-13T04:18:01Z',
};
const job = {
  id: 54,
  repo_id: 3,
  run_id: 44,
  handle: 'publish',
  name: 'Publish approved hotfix',
  attempt: 1,
  status: 'running',
};

function forge(result: Record<string, unknown> = {}, jobResult: Record<string, unknown> = {}, raced = false) {
  let seen = 0;
  let init: RequestInit | undefined;
  const requested: string[] = [];
  const send: typeof fetch = async (url, opts) => {
    const actual = new URL(String(url));
    assert.equal(actual.origin, 'https://git.szb.marcel.codes');
    assert.match(actual.pathname, /^\/api\/v1\/repos\/marcel\/forgehands\/actions\/runs\/44(?:\/jobs)?$/);
    requested.push(actual.pathname.slice(actual.pathname.indexOf('/runs/')));
    init = opts;
    return Response.json(
      actual.pathname.endsWith('/jobs')
        ? [{ ...job, ...jobResult }]
        : { ...run, ...result, ...(++seen === 2 && raced ? { status: 'cancelled' } : {}) },
    );
  };
  return { send, requested, init: () => init };
}

test('reads exact live operator dispatch twice and matches its only first-attempt job', async () => {
  const api = forge();
  const proof = await readHotfixOperatorApproval(input, hotfixForgeOn(api.send), now);
  assert.equal(proof?.confirmedBy, 'marcel');
  assert.equal(proof?.mergeSha, input.mergeSha);
  assert.equal(proof?.fixSha, input.fixSha);
  assert.equal(proof?.commentId, binding.commentId);
  assert.deepEqual(api.requested, ['/runs/44', '/runs/44/jobs', '/runs/44']);
  assert.equal(api.init()?.method, 'GET');
  assert.equal(api.init()?.redirect, 'error');
});

test('rejects disabled operation and wrong patch before contacting the forge', async () => {
  const api = forge();
  for (const change of [{ enabled: false }, { tag: 'v1.2.5' }, { workflowSha: '0'.repeat(40) }, { runId: '00044' }]) {
    assert.equal(await readHotfixOperatorApproval({ ...input, ...change }, hotfixForgeOn(api.send), now), null);
  }
  assert.deepEqual(api.requested, []);
});

test('rejects other actors, titles, workflow refs, stale runs and delivery not initiated by workflow_dispatch', async () => {
  for (const change of [
    { trigger_user: { id: 3, login: 'worker' } },
    { title: hotfixApprovalTitle({ ...input, headSha: input.mergeSha }) },
    { workflow_id: 'hotfix-stage.yaml' },
    { event_payload: '{}' },
    {
      event_payload: JSON.stringify({ inputs: { ...JSON.parse(run.event_payload).inputs, confirm_publish: 'false' } }),
    },
    {
      event_payload: JSON.stringify({ inputs: { ...JSON.parse(run.event_payload).inputs, merge_sha: input.headSha } }),
    },
    { prettyref: 'release/1.2' },
    { commit_sha: input.mergeSha },
    { created: '2026-12-13T04:00:00Z' },
    { trigger_event: 'push' },
    { status: 'success' },
    { is_fork_pull_request: true },
  ]) {
    const api = forge(change);
    assert.equal(await readHotfixOperatorApproval(input, hotfixForgeOn(api.send), now), null);
    assert.deepEqual(api.requested, ['/runs/44']);
  }
});

test('rejects reruns, wrong job identity, and dispatch cancellation during read-back', async () => {
  for (const api of [forge({}, { attempt: 2 }), forge({}, { repo_id: 4 }), forge({}, {}, true)]) {
    assert.equal(await readHotfixOperatorApproval(input, hotfixForgeOn(api.send), now), null);
  }
});

test('operator approval must name the exact successful separately enrolled stage run', async () => {
  const stage = { runId: '43', completionTime: Date.parse('2026-12-13T04:17:00Z') };
  const make = (runId: string) =>
    forge({
      event_payload: JSON.stringify({ inputs: { ...JSON.parse(run.event_payload).inputs, stage_run_id: runId } }),
    });
  assert.equal(
    (await readHotfixOperatorApproval({ ...input, stage }, hotfixForgeOn(make('43').send), now))?.confirmed,
    true,
  );
  assert.equal(await readHotfixOperatorApproval({ ...input, stage }, hotfixForgeOn(make('42').send), now), null);
  const later = { ...stage, completionTime: Date.parse('2026-12-13T04:19:00Z') };
  assert.equal(await readHotfixOperatorApproval({ ...input, stage: later }, hotfixForgeOn(make('43').send), now), null);
});
