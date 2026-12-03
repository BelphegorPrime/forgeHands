// @ts-nocheck -- shares the direct replay fixtures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { loadConfig } from '../src/config.ts';
import { JobStore } from '../src/store/jobs.ts';
import { API, CHANGES, ESCALATE, ctx, env, fakeApi, fakeForgejo, commentsOf, prEvent, quiet, starts } from './helpers/direct.ts';

const original = 'a'.repeat(40);
const changed = 'a'.repeat(39) + 'b';
const pull = (sha) => ({ state: 'open', merged: false, head: { sha } });

async function replay(start = pull(original), end = start, maxRounds = 2) {
  const config = loadConfig(env({ MAX_ROUNDS: String(maxRounds), FAILURE_ESCALATE: '1', LABEL_ROUTES: JSON.stringify({
    'ai:changes': { profile: CHANGES, tier: 'free', on: 'pull_request', escalate_to: 'ai:strong' },
    'ai:strong': { profile: ESCALATE, tier: 'strong' }
  }) }));
  const file = join(ctx.dir, 'jobs.json');
  const jobs = new JobStore(file);
  await jobs.load();
  let response = start;
  const forge = fakeForgejo({
    ['GET ' + API + '/pulls/34']: () => response,
    ['POST ' + API + '/issues/34/comments']: { id: 1 },
    ['GET ' + API + '/labels']: [{ id: 9, name: 'ai:blocked' }],
    ['POST ' + API + '/issues/34/labels']: [{ id: 9, name: 'ai:blocked' }]
  });
  const api = fakeApi();
  const dispatcher = new Dispatcher(config, jobs, (url, request) => String(url).startsWith('https://forge.example/') ? forge.send(url, request) : api(url, request), quiet, () => ctx.clock);
  const event = prEvent();
  event.pull_request.head_sha = 'f'.repeat(40);
  assert.equal((await dispatcher.enqueue(event)).status, 'queued');
  await dispatcher.tick();
  response = end;
  const finish = async () => {
    const running = jobs.list('running')[0];
    assert.ok(running);
    ctx.states[running.conversation_id] = 'finished';
    await dispatcher.tick();
  };
  return { dispatcher, event, jobs, finish, file, forge };
}

test('an empty round costs no budget and retries once before handover', async () => {
  const { dispatcher, event, jobs, finish, file, forge } = await replay();
  assert.equal(dispatcher.rounds(event), 1);
  await finish();
  const disk = new JobStore(file);
  await disk.load();
  const [first, retry] = disk.list();
  assert.equal(first.round_start_head, original);
  assert.equal(first.round_without_commit, true);
  assert.equal(first.status, 'failed');
  assert.equal(first.result, 'no_delivery');
  assert.ok(first.conversation_id);
  assert.equal(retry.failure_escalation, true);
  assert.notEqual(retry.key, first.key);
  assert.equal(dispatcher.rounds(event), 0);
  await dispatcher.tick();
  await finish();
  assert.equal(jobs.list().length, 2);
  assert.equal(jobs.list()[1].result, 'no_delivery');
  assert.equal(jobs.list()[1].round_start_head, original);
  assert.equal(dispatcher.rounds(event), 0);
  assert.deepEqual(starts().map((call) => call.body.agent_profile_id), [CHANGES, ESCALATE]);
  assert.ok(commentsOf(forge).some((text) => /no commit was pushed/i.test(text)));
  assert.ok(forge.wrote().includes('POST /issues/34/labels'));
});

for (const [name, start, end] of [
  ['changed full head', pull(original), pull(changed)],
  ['missing start head', pull(undefined), pull(original)],
  ['unreadable finish head', pull(original), { __status: 503 }],
  ['closed PR', pull(original), { ...pull(original), state: 'closed' }]
]) {
  test(`${name} preserves ordinary round handling`, async () => {
    const { dispatcher, event, jobs, finish, forge } = await replay(start, end);
    await finish();
    assert.equal(jobs.list().length, 1);
    assert.equal(jobs.list()[0].result, 'finished');
    assert.equal(jobs.list()[0].round_without_commit, undefined);
    assert.equal(dispatcher.rounds(event), 1);
    assert.ok(!commentsOf(forge).some((text) => /no commit was pushed/i.test(text)));
  });
}


test('an empty last allowed round already on the stronger profile goes to handover', async () => {
  const { dispatcher, event, jobs, finish, forge } = await replay(pull(original), pull(original), 1);
  assert.equal(dispatcher.rounds(event), 1);
  await finish();
  await dispatcher.tick();
  assert.equal(dispatcher.rounds(event), 0);
  assert.deepEqual(jobs.list().map((job) => job.result), ['no_delivery']);
  assert.deepEqual(starts().map((call) => call.body.agent_profile_id), [ESCALATE]);
  assert.ok(commentsOf(forge).some((text) => /no commit was pushed/i.test(text)));
  assert.ok(forge.wrote().includes('POST /issues/34/labels'));
});
