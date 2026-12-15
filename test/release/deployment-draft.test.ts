import assert from 'node:assert/strict';
import test from 'node:test';
import { type DeploymentDraftForge, proposeDeploymentDraft } from '#src/release/deployment-draft.js';
import { recordThrough } from '../helpers/record-forge.ts';

const image = 'ghcr.io/belphegorprime/forgehands';
const old = image + ':1.0.0-rc.9';
const digest = 'sha256:' + 'b'.repeat(64);
const source = 'c'.repeat(40);
const headSha = 'd'.repeat(40);
const policy = {
  enabled: true,
  repository: 'marcel/infrastructure',
  sourceRepository: 'example/forgehands',
  sourceUrl: 'https://forge.example/example/forgehands',
  base: 'main',
  path: 'stacks/forgehands/compose.yaml',
  image,
  previousPin: old,
};
const reason = (result: Awaited<ReturnType<typeof proposeDeploymentDraft>>) =>
  result.status === 'blocked' ? result.reason : undefined;
const original = 'services:\n  app:\n    image: "' + old + '" # preserve\n    user: node\n';

async function verifiedReceipt() {
  const input = {
    api: new URL('https://release.example/api/v1/repos/marcel/forgehands/'),
    token: 'test',
    tag: 'v1.0.0-rc.10',
    commitSha: 'a'.repeat(40),
    image,
    digest,
  };
  return recordThrough(input, async (_url, init) => {
    assert.equal(init?.method, 'GET');
    return Response.json({
      id: 8,
      draft: false,
      prerelease: true,
      tag_name: input.tag,
      target_commitish: input.commitSha,
      body: 'Merge commit: ' + input.commitSha + '\nVerified image: ' + image + '@' + digest,
    });
  });
}

function fixture() {
  type Branch = NonNullable<Awaited<ReturnType<DeploymentDraftForge['inspectBranch']>>>;
  type Pull = Awaited<ReturnType<DeploymentDraftForge['findPulls']>>[number];
  const world = {
    writes: [] as string[],
    ref: null as Branch | null,
    pulls: [] as Pull[],
    tip: source,
    lostBranch: false,
    lostPull: false,
  };
  const forge: DeploymentDraftForge = {
    repository: policy.repository,
    async readTip() {
      return world.tip;
    },
    async readFile(revision, path) {
      assert.equal(revision, world.tip);
      assert.equal(path, policy.path);
      return { mode: '100644', content: original };
    },
    async inspectBranch() {
      return world.ref;
    },
    async createBranch(branch, parent, path, content) {
      assert.equal(branch, 'deploy/release/v1.0.0-rc.10');
      assert.equal(world.ref, null);
      world.writes.push('branch');
      world.ref = { sha: headSha, parent, changes: [{ path, content, mode: '100644' }] };
      if (world.lostBranch) throw new Error('lost branch reply');
    },
    async findPulls() {
      return world.pulls;
    },
    async createDraft({ head, base, title, body }) {
      assert.equal(world.pulls.length, 0);
      assert.match(title, /^WIP: /);
      world.writes.push('draft');
      world.pulls.push({
        number: 12,
        repository: policy.repository,
        head,
        headSha,
        base,
        title,
        body,
        open: true,
        draft: true,
      });
      if (world.lostPull) throw new Error('lost draft reply');
    },
  };
  return { world, forge };
}

test('verified release receipt proposes a separate create-only draft with exactly one pin change', async () => {
  const receipt = await verifiedReceipt();
  const { world, forge } = fixture();
  assert.deepEqual(await proposeDeploymentDraft(receipt, policy, forge), {
    status: 'opened',
    pullRequest: 12,
    branch: 'deploy/release/v1.0.0-rc.10',
  });
  assert.deepEqual(world.ref?.changes, [
    { path: policy.path, mode: '100644', content: original.replace(old, image + '@' + digest) },
  ]);
  assert.match(world.pulls[0].body, /Verified release record: 8/);
  assert.ok(world.pulls[0].body.includes('Rollback: restore the previous image pin: ' + old));
  assert.equal((await proposeDeploymentDraft(receipt, policy, forge)).status, 'already_open');
  assert.deepEqual(world.writes, ['branch', 'draft']);
});

test('a draft never targets its own source repository, and the source link is the configured one', async () => {
  const receipt = await verifiedReceipt();
  const { forge } = fixture();
  forge.repository = 'example/forgehands';
  forge.readTip = async () => assert.fail('must not inspect the source repository as a target');
  assert.equal(
    reason(await proposeDeploymentDraft(receipt, { ...policy, repository: 'example/forgehands' }, forge)),
    'invalid_deployment_policy',
  );
  assert.equal(
    reason(
      await proposeDeploymentDraft(
        receipt,
        { ...policy, sourceUrl: 'https://forge.example/example/forgehands/' },
        forge,
      ),
    ),
    'invalid_deployment_policy',
  );
});

test('missing enrollment, wrong target and unverified evidence cannot write', async () => {
  const receipt = await verifiedReceipt();
  const { world, forge } = fixture();
  forge.readTip = async () => assert.fail('must not inspect an unenrolled target');
  assert.equal((await proposeDeploymentDraft(receipt, { ...policy, enabled: false }, forge)).status, 'disabled');
  assert.equal(
    reason(await proposeDeploymentDraft(receipt, { ...policy, repository: 'other/target' }, forge)),
    'invalid_deployment_policy',
  );
  assert.equal(
    reason(await proposeDeploymentDraft({ ...receipt, digest: 'latest' }, policy, forge)),
    'invalid_deployment_release_receipt',
  );
  assert.deepEqual(world.writes, []);
});

test('a base moving before branch creation is not written, and an ambiguous draft response is reconciled', async () => {
  const receipt = await verifiedReceipt();
  const stale = fixture();
  let reads = 0;
  stale.forge.readTip = async () => (++reads === 1 ? source : 'f'.repeat(40));
  assert.equal(reason(await proposeDeploymentDraft(receipt, policy, stale.forge)), 'deployment_base_moved');
  assert.deepEqual(stale.world.writes, []);

  const { world, forge } = fixture();
  world.lostBranch = world.lostPull = true;
  assert.equal((await proposeDeploymentDraft(receipt, policy, forge)).status, 'already_open');
  assert.deepEqual(world.writes, ['branch', 'draft']);
});

test('a conflicting branch or manually promoted pull is never modified', async () => {
  const receipt = await verifiedReceipt();
  const { world, forge } = fixture();
  world.ref = { sha: headSha, parent: source, changes: [{ path: policy.path, mode: '100644', content: 'other' }] };
  assert.equal(reason(await proposeDeploymentDraft(receipt, policy, forge)), 'deployment_branch_conflict');
  assert.deepEqual(world.writes, []);
  world.ref = null;
  await proposeDeploymentDraft(receipt, policy, forge);
  world.pulls[0].draft = false;
  assert.equal(reason(await proposeDeploymentDraft(receipt, policy, forge)), 'deployment_draft_conflict');
  assert.deepEqual(world.writes, ['branch', 'draft']);
});

test('the verified default branch has an ordinary file and exactly one pin before any write', async () => {
  const receipt = await verifiedReceipt();
  for (const [mode, content, expected] of [
    ['120000', original, 'invalid_deployment_file'],
    ['100644', original + '  another:\n    image: ' + old + '\n', 'deployment_pin_missing_or_ambiguous'],
  ]) {
    const { forge, world } = fixture();
    forge.readFile = async () => ({ mode, content });
    assert.equal(reason(await proposeDeploymentDraft(receipt, policy, forge)), expected);
    assert.deepEqual(world.writes, []);
  }
});

test('if the verified head changes before PR creation, no draft is opened', async () => {
  const { forge, world } = fixture();
  const receipt = await verifiedReceipt();
  const inspect = forge.inspectBranch;
  let inspections = 0;
  forge.inspectBranch = async (branch) => {
    const observed = await inspect(branch);
    return ++inspections === 3 && observed ? { ...observed, sha: 'e'.repeat(40) } : observed;
  };
  assert.equal(reason(await proposeDeploymentDraft(receipt, policy, forge)), 'deployment_branch_moved');
  assert.deepEqual(world.writes, ['branch']);
});
