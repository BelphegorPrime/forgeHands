// @ts-nocheck -- shares the deliberately loose direct-mode fixtures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build, ctx, event, repo, starts, webhook } from './helpers/direct.ts';

test('a repository pause accepts a matching webhook and lets its active run finish', async (t) => {
  const { config, dispatcher, jobs } = await build({ MAX_CONCURRENT: '2' });
  assert.equal((await dispatcher.enqueue(event('ai:ready', 1))).status, 'queued');
  await dispatcher.tick();
  const [active] = jobs.list('running');
  assert.equal(active.event.issue.number, 1);
  assert.ok(active.conversation_id);
  const pollPath = '/api/conversations/' + active.conversation_id;
  assert.equal(starts().length, 1);

  await dispatcher.changeControl('pause', { repository: repo }, 'test');
  const hook = await webhook(config, dispatcher);
  t.after(() => hook.close());
  assert.deepEqual(await hook.post(2, 'opened', ['ai:ready']), { code: 202, status: 'queued' });
  const held = jobs.list('queued').find((job) => job.event.issue.number === 2);
  assert.ok(held);

  await dispatcher.tick();
  assert.equal(active.status, 'running');
  assert.equal(held.status, 'queued');
  assert.equal(starts().length, 1, 'a matching ticket cannot use the spare slot while paused');

  ctx.states[active.conversation_id] = 'finished';
  const before = ctx.calls.length;
  await dispatcher.tick();
  assert.ok(ctx.calls.slice(before).some(({ method, path }) => method === 'GET' && path === pollPath));
  assert.equal(active.status, 'done');
  assert.equal(active.result, 'finished');
  assert.equal(held.status, 'queued');
  assert.equal(starts().length, 1, 'finishing an active run does not release the pause');
});

test('overlapping repository and route pauses release a queued ticket only after both resume', async () => {
  const unrelatedRepo = 'owner/other';
  const { dispatcher, jobs } = await build({
    ALLOWED_REPOS: repo + ',' + unrelatedRepo,
    MAX_CONCURRENT: '2',
    MAX_CONCURRENT_PER_TIER: '2',
  });
  const repositoryPause = { repository: repo };
  const routePause = { route: 'ai:ready' };
  await dispatcher.changeControl('pause', repositoryPause, 'test');
  await dispatcher.changeControl('pause', routePause, 'test');

  assert.equal((await dispatcher.enqueue(event('ai:ready', 1))).status, 'queued');
  const unrelated = event('ai:escalate', 2);
  unrelated.repository = {
    ...unrelated.repository,
    full_name: unrelatedRepo,
    clone_url: 'https://forge.example/owner/other.git',
  };
  unrelated.issue.html_url = 'https://forge.example/owner/other/issues/2';
  assert.equal((await dispatcher.enqueue(unrelated)).status, 'queued');

  const held = jobs.list('queued').find((job) => job.event.issue.number === 1);
  assert.ok(held);
  await dispatcher.tick();
  assert.deepEqual(
    jobs.list('running').map((job) => job.event.repository.full_name),
    [unrelatedRepo],
  );
  assert.equal(held.status, 'queued');
  assert.equal(starts().length, 1, 'neither pause blocks the unrelated start');

  await dispatcher.changeControl('resume', repositoryPause, 'test');
  await dispatcher.tick();
  assert.equal(held.status, 'queued');
  assert.equal(starts().length, 1, 'the route pause still blocks the spare slot');

  await dispatcher.changeControl('resume', routePause, 'test');
  await dispatcher.tick();
  assert.equal(held.status, 'running');
  assert.ok(held.conversation_id);
  assert.equal(starts().length, 2, 'clearing both pauses starts the held ticket once');
});
