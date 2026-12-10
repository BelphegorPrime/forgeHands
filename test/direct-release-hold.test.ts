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
