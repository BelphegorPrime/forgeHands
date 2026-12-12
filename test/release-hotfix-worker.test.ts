// @ts-nocheck -- shares the deliberately loose direct-mode fixtures.
import assert from 'node:assert/strict';
import test from 'node:test';
import { hotfixWorkerEvent } from '../src/release/hotfix-worker.ts';
import { JobStore } from '../src/store/jobs.ts';
import { build, ctx, event, repo, starts } from './helpers/direct.ts';

const sha = 'a'.repeat(40);
const label = 'ai:ready';
const hotfix = {
  repository: repo,
  issue: 12,
  commentId: 61,
  authorizedBy: 'marcel',
  branch: 'release/1.2',
  baseSha: sha,
};
const options = {
  HUMAN_LOGIN: 'marcel',
  FORGEJO_HOTFIX_HOLD_FROM: '2026-12-12T00:00:00Z',
  RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
};

function stage(jobs, binding) {
  return jobs.add({
    key: repo + '#12:' + label,
    label,
    event: event(label, 12, { type: hotfixWorkerEvent, source: 'forgejo' }),
    status: 'queued',
    created: ctx.clock,
    ...(binding === undefined ? {} : { hotfixWorker: binding }),
  });
}

test('scheduler uses persisted hotfix binding and proves the precise release branch before worker start', async () => {
  const { jobs, dispatcher } = await build(options);
  const old = stage(jobs, hotfix);
  await jobs.persist(ctx.clock);
  const fresh = new JobStore(jobs.file);
  await fresh.load();
  const job = fresh.list().find((row) => row.id === old.id);
  dispatcher.forge.branchTip = async (target, branch) => {
    assert.equal(target, repo);
    assert.equal(branch, hotfix.branch);
    return sha;
  };
  dispatcher.openDependencies = async () => [];
  assert.equal(await dispatcher.scheduler.startJob(job, ctx.clock), true);
  assert.equal(starts().length, 1);
  const prompt = starts()[0].body.initial_message.content[0].text;
  assert.ok(prompt.startsWith('Hotfix checkout and delivery (trusted rule):'));
  assert.ok(prompt.includes(hotfix.branch + ' at verified commit ' + sha));
  assert.ok(prompt.includes('Open or reuse a PR into release/1.2 only.'));
});

test('missing binding, another SHA, or disabled intake cannot turn a hotfix into an ordinary worker start', async () => {
  for (const [config, binding] of [
    [options, undefined],
    [options, hotfix],
    [{ ...options, FORGEJO_HOTFIX_HOLD_FROM: '' }, hotfix],
  ]) {
    const { jobs, dispatcher } = await build(config);
    const job = stage(jobs, binding);
    dispatcher.forge.branchTip = async () => 'b'.repeat(40);
    dispatcher.openDependencies = async () => assert.fail('hotfix must already be blocked');
    assert.equal(await dispatcher.scheduler.startJob(job, ctx.clock), true);
    assert.equal(job.result, 'hotfix_base_unverified');
  }
  assert.deepEqual(starts(), []);
});
