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

async function replay(start = pull(original), end = start, maxRounds = 2, readComments = () => []) {
  const config = loadConfig(env({ MAX_ROUNDS: String(maxRounds), FAILURE_ESCALATE: '1', LABEL_ROUTES: JSON.stringify({
    'ai:changes': { profile: CHANGES, tier: 'free', on: 'pull_request', escalate_to: 'ai:strong' },
    'ci:success': { profile: ESCALATE, tier: 'free', on: 'ci_success' },
    'ai:strong': { profile: ESCALATE, tier: 'strong' }
  }) }));
  const file = join(ctx.dir, 'jobs.json');
  const jobs = new JobStore(file);
  await jobs.load();
  let response = start;
  const forge = fakeForgejo({
    ['GET /api/v1/user']: { login: 'openhands' },
    ['GET ' + API + '/issues/34/comments']: readComments,
    ['GET ' + API + '/commits/' + original + '/status']: { state: 'success', total_count: 1 },
    ['GET ' + API + '/pulls/34']: () => response,
    ['POST ' + API + '/issues/34/comments']: { id: 1 },
    ['GET ' + API + '/issues/34/labels']: [],
    ['GET ' + API + '/labels']: [{ id: 9, name: 'ai:blocked' }],
    ['POST ' + API + '/issues/34/labels']: [{ id: 9, name: 'ai:blocked' }]
  });
  const api = fakeApi();
  const dispatch = (store) => new Dispatcher(config, store, (url, request) => String(url).startsWith('https://forge.example/') ? forge.send(url, request) : api(url, request), quiet, () => ctx.clock);
  const dispatcher = dispatch(jobs);
  const event = prEvent();
  event.pull_request.head_sha = 'f'.repeat(40);
  assert.equal((await dispatcher.enqueue(event)).status, 'queued');
  await dispatcher.tick();
  response = end;
  const finish = async (active = dispatcher, store = jobs) => {
    const running = store.list('running')[0];
    assert.ok(running);
    ctx.states[running.conversation_id] = 'finished';
    await active.tick();
  };
  return { dispatcher, dispatch, event, jobs, finish, file, forge };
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

const rebuttal = (sha = original) => `No change needed
Head: ${sha}
Finding: The reviewer said the parser accepts empty names.
Explanation: Empty names are rejected before parsing the value.
Evidence: src/parser.ts:42 and test/parser.test.ts:19`;

const prComment = (body, login = 'openhands', at = ctx.clock) => ({
  id: 8, user: { login }, created_at: new Date(at).toISOString(), body
});

test('a worker rebuttal after NOT OK starts exactly one same-head review across restart', async () => {
  const comments = [prComment('## Verdict: NOT OK\nThe parser accepts empty names.', 'reviewer')];
  const { dispatcher, dispatch, event, file, jobs, finish, forge } = await replay(pull(original), pull(original), 2, () => comments);
  ctx.clock += 2000;
  comments.push(prComment(rebuttal()));
  await finish();
  await dispatcher.tick();
  const reviews = (store) => store.list().filter((job) => job.event.type === 'ci.success');
  assert.equal(reviews(jobs).length, 1);
  assert.equal(reviews(jobs)[0].event.ci.commit_sha, original);
  assert.equal(jobs.list().some((job) => job.failure_escalation), false);
  assert.equal(jobs.list().find((job) => job.round_without_commit).result, 'no_delivery');
  assert.match(starts().at(-1).body.initial_message.content[0].text, /comment #8/);
  ctx.clock += 2000;
  await finish();
  assert.equal(reviews(jobs)[0].verdict_retry, undefined);
  assert.ok(commentsOf(forge).some((text) => /without a fresh verdict/.test(text)));

  const disk = new JobStore(file);
  await disk.load();
  const restarted = dispatch(disk);
  ctx.clock += 2000;
  assert.equal((await restarted.enqueue({ ...event, label_event: false })).status, 'queued');
  await restarted.tick();
  ctx.clock += 2000;
  comments.push({ ...prComment(rebuttal()), id: 9 });
  await finish(restarted, disk);
  assert.equal(reviews(disk).length, 1);
  assert.ok(disk.list().some((job) => job.failure_escalation));
});

for (const [name, evidence, head] of [
  ['edited old', () => ({ ...prComment(rebuttal(), 'openhands', ctx.clock - 3000), updated_at: new Date(ctx.clock).toISOString() }), original],
  ['unauthorized', () => prComment(rebuttal(), 'someone-else'), original],
  ['wrong head', () => prComment(rebuttal(changed)), original],
  ['bare claim', () => prComment(rebuttal().replace(/Evidence:.*/, 'Evidence: tests pass')), original],
  ['unrelated', () => prComment(rebuttal().replace('No change needed', 'Status update')), original],
  ['old head after advancement', () => prComment(rebuttal()), changed],
]) {
  test(`${name} does not start a same-head review`, async () => {
    const comments = [];
    const { jobs, finish } = await replay(pull(head), pull(head), 2, () => comments);
    ctx.clock += 2000;
    comments.push(evidence());
    await finish();
    assert.equal(jobs.list().some((job) => job.event.type === 'ci.success'), false);
    assert.ok(jobs.list().some((job) => job.failure_escalation));
  });
}
