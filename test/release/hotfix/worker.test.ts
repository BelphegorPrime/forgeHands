// @ts-nocheck -- shares the deliberately loose direct-mode fixtures.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { holdHotfixIntent } from '../../../src/release/held-intent.ts';
import { hotfixWorkerEvent } from '../../../src/release/hotfix/worker.ts';
import { JobStore } from '../../../src/store/jobs.ts';
import { build, ctx, event, repo, starts, WORKER } from '../../helpers/direct.ts';

const sha = 'a'.repeat(40);
const label = 'ai:ready';
const hotfix = {
  repository: repo,
  issue: 12,
  commentId: 61,
  authorizedBy: 'marcel',
  branch: 'release/1.2',
  baseSha: sha,
  baseTag: 'v1.2.3',
  nextVersion: '1.2.4',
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
  assert.ok(prompt.includes('stable tag is v1.2.3; the separate release procedure may publish only v1.2.4.'));
});

test('missing binding, another SHA, or disabled intake cannot turn a hotfix into an ordinary worker start', async () => {
  for (const [config, binding] of [
    [options, undefined],
    [options, hotfix],
    [options, { ...hotfix, baseTag: 'v1.3.3' }],
    [options, { ...hotfix, baseTag: 'v1.2.3-rc.1' }],
    [options, { ...hotfix, nextVersion: '1.2.5' }],
    [options, { ...hotfix, nextVersion: undefined }],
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

test('trusted handoff resolves the stored request into exactly one job, never provisioning or starting implicitly', async () => {
  const directory = join(ctx.dir, 'checkout');
  await mkdir(directory);
  const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
  git('init', '-q', '--initial-branch=main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.com');
  git('commit', '--allow-empty', '-qm', 'stable');
  const pin = git('rev-parse', 'HEAD');
  git('tag', 'v1.2.3');
  ctx.clock = Date.parse('2026-12-12T00:01:00Z');
  const { config, jobs, dispatcher } = await build(options);
  const holds = config.dataFile + '.hotfix-holds';
  await mkdir(holds, { mode: 0o700 });
  await holdHotfixIntent(
    holds,
    {
      repository: repo,
      issue: 12,
      commentId: 61,
      author: 'marcel',
      createdAt: ctx.clock - 1,
    },
    'release/1.2',
  );
  dispatcher.forge.getIssue = async () => ({ number: 12, state: 'open', body: 'Base: main', labels: [] });
  dispatcher.forge.getRepository = async () => ({ default_branch: 'main' });
  dispatcher.forge.branchTip = async () => pin;
  const input = {
    repository: repo,
    issue: 12,
    commentId: 61,
    evidence: {
      repository: repo,
      directory,
      refsComplete: true,
      releases: [{ tag: 'v1.2.3', commitSha: pin, published: true }],
    },
  };
  assert.deepEqual(await dispatcher.stageHeldHotfix(input, label), { status: 'needs_release_branch' });
  git('update-ref', 'refs/remotes/origin/release/1.2', pin);
  const results = await Promise.all([
    dispatcher.stageHeldHotfix(input, label),
    dispatcher.stageHeldHotfix(input, label),
  ]);
  assert.deepEqual(
    results.map((r) => r.status),
    ['staged', 'duplicate'],
  );
  assert.deepEqual(starts(), []);
  const fresh = new JobStore(jobs.file);
  await fresh.load();
  assert.equal(fresh.list().length, 1);
  assert.deepEqual(fresh.list()[0].hotfixWorker, { ...hotfix, baseSha: pin });
});

test('a held hotfix is staged once: a job that left the ledger, or a restart, does not stage its comment again', async () => {
  const directory = join(ctx.dir, 'checkout');
  await mkdir(directory);
  const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
  git('init', '-q', '--initial-branch=main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.com');
  git('commit', '--allow-empty', '-qm', 'stable');
  const pin = git('rev-parse', 'HEAD');
  git('tag', 'v1.2.3');
  ctx.clock = Date.parse('2026-12-12T00:01:00Z');
  const { config, jobs, dispatcher } = await build(options);
  const holds = config.dataFile + '.hotfix-holds';
  await mkdir(holds, { mode: 0o700 });
  await holdHotfixIntent(
    holds,
    { repository: repo, issue: 12, commentId: 61, author: 'marcel', createdAt: ctx.clock - 1 },
    'release/1.2',
  );
  dispatcher.forge.getIssue = async () => ({ number: 12, state: 'open', body: 'Base: main', labels: [] });
  dispatcher.forge.getRepository = async () => ({ default_branch: 'main' });
  dispatcher.forge.branchTip = async () => pin;
  const input = {
    repository: repo,
    issue: 12,
    commentId: 61,
    evidence: {
      repository: repo,
      directory,
      refsComplete: true,
      releases: [{ tag: 'v1.2.3', commitSha: pin, published: true }],
    },
  };
  git('update-ref', 'refs/remotes/origin/release/1.2', pin);
  assert.deepEqual((await dispatcher.stageHeldHotfix(input, label)).status, 'staged');
  // Retention removes the finished job; the stage of the comment is still in the ledger.
  for (const job of jobs.list()) jobs.remove(job.id);
  assert.deepEqual((await dispatcher.stageHeldHotfix(input, label)).status, 'duplicate');
  const restarted = new JobStore(jobs.file, { error() {} });
  await restarted.load();
  assert.deepEqual(Object.keys(restarted.meta.hotfix_stages ?? {}), [repo + '#61']);
});

test('hotfix review checks the exact PR head, base and CI; normal merge cannot take over', async () => {
  const review = 'ai:review';
  const extra = {
    ...options,
    LABEL_ROUTES: JSON.stringify({
      [label]: { profile: WORKER, tier: 'free' },
      [review]: { profile: WORKER, tier: 'free', on: 'ci_success' },
    }),
  };
  const { config, jobs, dispatcher } = await build(extra);
  config.mergePolicy.set(repo, {});
  stage(jobs, hotfix).status = 'done';
  const head = 'c'.repeat(40);
  const reviewEvent = event(review, 12, {
    type: 'ci.success',
    source: 'forgejo',
    pull_request: { number: 25, head_ref: 'ai/issue-12' },
    ci: { commit_sha: head },
  });
  const pr = {
    number: 25,
    state: 'open',
    merged: false,
    head: { ref: 'ai/issue-12', sha: head, repo: { full_name: repo } },
    base: { ref: 'release/1.2', sha },
  };
  dispatcher.forge.branchTip = async () => sha;
  dispatcher.merger.ciGreen = async () => 'green';
  const schedule = (i) =>
    jobs.add({ key: 'review' + i, label: review, event: reviewEvent, status: 'queued', created: ctx.clock });
  let n = 0;
  for (const wrong of [
    { ...pr, base: { ref: 'main', sha } },
    { ...pr, base: { ref: 'release/1.2', sha: 'b'.repeat(40) } },
    { ...pr, head: { ...pr.head, sha: 'b'.repeat(40) } },
    { ...pr, head: { ...pr.head, repo: { full_name: 'owner/fork' } } },
  ]) {
    dispatcher.forge.getPull = async () => wrong;
    const job = schedule(n++);
    assert.equal(await dispatcher.scheduler.startJob(job, ctx.clock), true);
    assert.equal(job.result, 'hotfix_review_unverified');
  }
  assert.equal(starts().length, 0);
  dispatcher.forge.getPull = async () => pr;
  dispatcher.merger.forge.getPull = async () => ({ ...pr, base: { ref: 'main', sha } });
  dispatcher.merger.forge.mergePull = async () => assert.fail('hotfix must not use normal merge');
  assert.equal(await dispatcher.merger.handle(reviewEvent), 'hotfix_requires_release_flow');
  assert.equal(await dispatcher.scheduler.startJob(schedule(n), ctx.clock), true);
  assert.equal(starts().length, 1);
  assert.match(starts()[0].body.initial_message.content[0].text, /Hotfix review .* release branch release\/1\.2/);
});
