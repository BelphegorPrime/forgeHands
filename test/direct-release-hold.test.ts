// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// A release route is held at the scheduler until its follow-up has validated and serialized release starts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WORKER, build, ctx, event, repo, starts } from './helpers/direct.ts';

test('a queued release job does not start and is not mutated, while a queued ready job still starts', async () => {
  const { jobs, dispatcher } = await build({
    LABEL_ROUTES: JSON.stringify({
      'ai:ready': { profile: WORKER, tier: 'free' },
      'ai:release': { profile: WORKER, tier: 'free', on: 'release' },
    }),
    RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
    HUMAN_LOGIN: 'marcel',
  });
  const releaseJob = jobs.add({
    key: repo + '#848:ai:release',
    label: 'ai:release',
    event: event('ai:release', 848),
    status: 'queued',
    created: ctx.clock - 1000,
  });
  const readyJob = jobs.add({
    key: repo + '#849:ai:ready',
    label: 'ai:ready',
    event: event('ai:ready', 849),
    status: 'queued',
    created: ctx.clock - 500,
  });
  const before = structuredClone(releaseJob);

  // The direct start call must obey the same hold as the tick.
  assert.equal(await dispatcher.startJob(releaseJob, ctx.clock), false);
  assert.deepEqual(releaseJob, before);
  assert.deepEqual(starts(), []);

  await dispatcher.tick();

  assert.deepEqual(releaseJob, before);
  assert.equal(readyJob.status, 'running');
  assert.equal(starts().length, 1);
  assert.match(starts()[0].body.initial_message.content[0].text, /#849|849/);
});

test('admitted release stays parked across restart without blocking work in another repository', async () => {
  const otherRepo = 'owner/other';
  const label = 'ai:release';
  const config = {
    ALLOWED_REPOS: repo + ',' + otherRepo,
    LABEL_ROUTES: JSON.stringify({
      'ai:ready': { profile: WORKER, tier: 'free' },
      [label]: { profile: WORKER, tier: 'free', on: 'release' },
    }),
    RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
    HUMAN_LOGIN: 'marcel',
  };
  const admitted = await build(config);
  const authorization = { repository: repo, issue: 850, label, login: 'marcel', deliveryId: 'native-release-fixture' };
  const request = event(label, authorization.issue, { native_label_added: label });
  assert.equal((await admitted.dispatcher.enqueueRelease(request, authorization)).status, 'queued');

  const restored = await build(config);
  const release = restored.jobs.list()[0];
  assert.deepEqual(release.releaseAuthorization, authorization);
  const before = structuredClone(release);
  const other = event('ai:ready', 851, {
    repository: { full_name: otherRepo, clone_url: 'https://forge.example/owner/other.git', default_branch: 'main' },
  });
  assert.equal((await restored.dispatcher.enqueue(other, { wake: false })).status, 'queued');

  for (let tick = 0; tick < 2; tick += 1) {
    ctx.clock += 60_000;
    await restored.dispatcher.tick();
    assert.deepEqual(release, before);
  }

  assert.equal(starts().length, 1);
  const running = restored.jobs.list('running');
  assert.equal(running.length, 1);
  assert.equal(running[0].event.repository.full_name, otherRepo);
  assert.equal(running[0].event.issue.number, 851);
  assert.equal((await build(config)).jobs.list().find((job) => job.id === release.id)?.status, 'queued');
});
