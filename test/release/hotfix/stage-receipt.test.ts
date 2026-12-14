import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dispatchVerifiedHotfixStage } from '../../../src/release/hotfix/stage-dispatch.ts';
import {
  decodeHotfixStageDispatch,
  readHotfixStageReceipt,
  writeHotfixStageReceipt,
} from '../../../src/release/hotfix/stage-receipt.ts';

const binding = {
  origin: 'https://forge.example',
  repository: 'marcel/forgehands',
  issue: 16,
  commentId: 99,
  authorizedBy: 'marcel',
  branch: 'release/1.2',
  baseSha: 'a'.repeat(40),
  baseTag: 'v1.2.3',
  nextVersion: '1.2.4',
};
const evidence = {
  binding,
  pullNumber: 1168,
  publishedBaseSha: binding.baseSha,
  fixSha: 'b'.repeat(40),
  reviewedSha: 'c'.repeat(40),
};

test('a concurrent retry is idempotent and a conflicting receipt cannot replace it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fh-stage-receipt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const competing = { ...evidence, reviewedSha: 'd'.repeat(40) };
  const writes = await Promise.all([writeHotfixStageReceipt(dir, evidence), writeHotfixStageReceipt(dir, competing)]);
  assert.equal(writes.filter(Boolean).length, 1);
  const winner = writes[0] ? evidence : competing;
  const loser = writes[0] ? competing : evidence;
  assert.equal(await writeHotfixStageReceipt(dir, winner), true);
  assert.equal(await writeHotfixStageReceipt(dir, loser), false);
  assert.equal(
    (await readHotfixStageReceipt(dir, binding.repository, evidence.pullNumber))?.reviewedSha,
    winner.reviewedSha,
  );
  assert.equal(await readHotfixStageReceipt(dir, 'unrelated/forgehands', evidence.pullNumber), null);
  assert.equal(await readHotfixStageReceipt(dir, binding.repository, 17), null);
  assert.equal((await readdir(dir)).length, 1);
});

test('rejects shared paths, redirected files and oversized receipts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'fh-stage-permissions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'private');
  await mkdir(dir, { mode: 0o700 });
  assert.equal(await writeHotfixStageReceipt(dir, evidence), true);
  const [name] = await readdir(dir);
  const file = join(dir, name);
  await chmod(dir, 0o755);
  assert.equal(await readHotfixStageReceipt(dir, binding.repository, evidence.pullNumber), null);
  assert.equal(await writeHotfixStageReceipt(dir, evidence), false);
  await chmod(dir, 0o700);
  await chmod(file, 0o644);
  assert.equal(await readHotfixStageReceipt(dir, binding.repository, evidence.pullNumber), null);
  await chmod(file, 0o600);
  const moved = join(root, 'original');
  await rename(file, moved);
  await symlink(moved, file);
  assert.equal(await readHotfixStageReceipt(dir, binding.repository, evidence.pullNumber), null);
  assert.equal(await writeHotfixStageReceipt(dir, evidence), false);
  await rm(file);
  await writeFile(file, 'a'.repeat(4097), { mode: 0o600 });
  assert.equal(await readHotfixStageReceipt(dir, binding.repository, evidence.pullNumber), null);
});

test('only a durable exact receipt can dispatch; lost responses never start a second run', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fh-stage-dispatch-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // A start whose answer is lost must never be sent again: the forge records every attempt and then fails.
  const attempts: Array<{ repository: string; workflow: string; ref: string; inputs: Record<string, any> }> = [];
  const lost = {
    dispatchWorkflow: async (repository: string, workflow: string, ref: string, inputs: Record<string, any>) => {
      attempts.push({ repository, workflow, ref, inputs });
      throw new Error('test response lost after queueing');
    },
  };
  const input = {
    enabled: true,
    dryRun: false,
    forge: lost,
    repository: binding.repository,
    pullNumber: evidence.pullNumber,
    reviewedSha: evidence.reviewedSha,
    directory,
  };
  assert.equal((await dispatchVerifiedHotfixStage(input)).status, 'blocked');
  assert.equal(await writeHotfixStageReceipt(directory, evidence), true);
  assert.equal((await dispatchVerifiedHotfixStage({ ...input, enabled: false })).status, 'blocked');
  assert.equal((await dispatchVerifiedHotfixStage({ ...input, dryRun: true })).status, 'blocked');
  assert.equal((await dispatchVerifiedHotfixStage({ ...input, repository: 'another/forgehands' })).status, 'blocked');
  assert.equal((await dispatchVerifiedHotfixStage({ ...input, reviewedSha: 'b'.repeat(40) })).status, 'blocked');
  assert.equal(attempts.length, 0);
  const two = await Promise.all([dispatchVerifiedHotfixStage(input), dispatchVerifiedHotfixStage(input)]);
  assert.deepEqual(two.map(({ status }) => status).sort(), ['dispatch_already_attempted', 'dispatch_unconfirmed']);
  assert.equal(attempts.length, 1);
  assert.equal((await dispatchVerifiedHotfixStage(input)).status, 'dispatch_already_attempted');
  assert.equal(attempts.length, 1);
  const [{ repository, workflow, ref, inputs }] = attempts;
  assert.equal(repository, binding.repository);
  assert.equal(workflow, 'hotfix-stage-anchor.yaml');
  assert.equal(ref, 'master');
  assert.deepEqual(decodeHotfixStageDispatch(inputs.receipt, inputs.receipt_digest), {
    ...evidence,
    kind: 'forgehands-hotfix-stage',
    version: 1,
  });
});
