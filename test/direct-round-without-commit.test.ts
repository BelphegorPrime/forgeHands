// @ts-nocheck -- shares the direct replay fixtures.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { createApp } from '#src/server/app.js';
import { DeliveryStore } from '#src/store/deliveries.js';
import { JobStore } from '#src/store/jobs.js';
import {
  API,
  CHANGES,
  commentsOf,
  ctx,
  ESCALATE,
  env,
  fakeApi,
  fakeForgejo,
  prEvent,
  quiet,
  starts,
} from './helpers/direct.ts';

const original = 'a'.repeat(40);
const changed = 'a'.repeat(39) + 'b';
const pull = (sha) => ({ state: 'open', merged: false, head: { sha } });

async function roundMetrics(dispatcher, event) {
  const config = loadConfig(env());
  const server = createApp(config, new DeliveryStore(config.dataFile), undefined, quiet, dispatcher);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/metrics`);
    assert.equal(response.status, 200);
    const lines = (await response.text()).split('\n');
    const prefix = 'forgehands_rounds_without_commit_total';
    const series = `${prefix}{repository="${event.repository.full_name}"} `;
    assert.deepEqual(
      lines.filter((line) => line.startsWith(prefix) && !line.startsWith(series)),
      [],
    );
    return Number(lines.find((line) => line.startsWith(series))?.slice(series.length) ?? 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
async function replay(
  start = pull(original),
  end = start,
  maxRounds = 2,
  readComments = () => [],
  readReviews = () => [],
  verdictSource = 'comment',
  settings = {},
) {
  const config = loadConfig(
    env({
      ...settings.env,
      MAX_ROUNDS: String(maxRounds),
      FAILURE_ESCALATE: '1',
      VERDICT_SOURCE: verdictSource,
      LABEL_ROUTES: JSON.stringify({
        'ai:changes': { profile: CHANGES, tier: 'free', on: 'pull_request', escalate_to: 'ai:strong' },
        'ci:success': { profile: ESCALATE, tier: 'free', on: 'ci_success' },
        'ai:strong': { profile: ESCALATE, tier: 'strong' },
        ...settings.routes,
      }),
    }),
  );
  const file = join(ctx.dir, 'jobs.json');
  const jobs = new JobStore(file);
  await jobs.load();
  let response = start;
  const forge = fakeForgejo({
    ['GET /api/v1/user']: { login: 'openhands' },
    ['GET ' + API + '/issues/34/comments']: readComments,
    ['GET ' + API + '/pulls/34/reviews']: readReviews,
    ['GET ' + API + '/commits/' + original + '/status']: { state: 'success', total_count: 1 },
    ['GET ' + API + '/pulls/34']: () => response,
    ['POST ' + API + '/issues/34/comments']: { id: 1 },
    ['GET ' + API + '/issues/34/labels']: [],
    ['GET ' + API + '/labels']: [{ id: 9, name: 'ai:blocked' }],
    ['POST ' + API + '/issues/34/labels']: [{ id: 9, name: 'ai:blocked' }],
  });
  const api = fakeApi();
  const dispatch = (store) =>
    createDispatcher(
      config,
      store,
      (url, request) => {
        const authorization = new Headers(request?.headers).get('authorization');
        if (String(url).endsWith('/api/v1/user') && settings.reviewers && authorization) {
          const login = settings.reviewers[authorization.split(/\s+/).at(-1)];
          if (login) return Promise.resolve(Response.json({ login }));
        }
        return String(url).startsWith('https://forge.example/') ? forge.send(url, request) : api(url, request);
      },
      quiet,
      () => ctx.clock,
    );
  const dispatcher = dispatch(jobs);
  const event = prEvent();
  if (settings.review) event.review = settings.review;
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
  const before = await roundMetrics(dispatcher, event);
  await finish();
  assert.equal(await roundMetrics(dispatcher, event), before + 1);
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
  await dispatcher.tick();
  assert.equal(await roundMetrics(dispatcher, event), before + 2);
  assert.equal(jobs.list().length, 2);
  assert.equal(jobs.list()[1].result, 'no_delivery');
  assert.equal(jobs.list()[1].round_start_head, original);
  assert.equal(dispatcher.rounds(event), 0);
  assert.deepEqual(
    starts().map((call) => call.body.agent_profile_id),
    [CHANGES, ESCALATE],
  );
  assert.ok(commentsOf(forge).some((text) => /no commit was pushed/i.test(text)));
  assert.ok(forge.wrote().includes('POST /issues/34/labels'));
});

for (const [name, start, end] of [
  ['changed full head', pull(original), pull(changed)],
  ['missing start head', pull(undefined), pull(original)],
  ['unreadable finish head', pull(original), { __status: 503 }],
  ['closed PR', pull(original), { ...pull(original), state: 'closed' }],
]) {
  test(`${name} preserves ordinary round handling`, async () => {
    const { dispatcher, event, jobs, finish, forge } = await replay(start, end);
    const before = await roundMetrics(dispatcher, event);
    await finish();
    assert.equal(await roundMetrics(dispatcher, event), before);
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
  assert.deepEqual(
    jobs.list().map((job) => job.result),
    ['no_delivery'],
  );
  assert.deepEqual(
    starts().map((call) => call.body.agent_profile_id),
    [ESCALATE],
  );
  assert.ok(commentsOf(forge).some((text) => /no commit was pushed/i.test(text)));
  assert.ok(forge.wrote().includes('POST /issues/34/labels'));
});

const rebuttal = (sha = original) => `No change needed
Head: ${sha}
Finding: src/parser.ts | Empty names accepted
Explanation: Empty names are rejected before parsing the value.
Evidence: src/parser.ts:42 and test/parser.test.ts:19`;

const prComment = (body, login = 'openhands', at = ctx.clock) => ({
  id: 8,
  user: { login },
  created_at: new Date(at).toISOString(),
  body,
});

const priorRejection = (sha = original) =>
  prComment('## Verdict: NOT OK\nReviewed head: ' + sha + '\nBlocking finding: src/parser.ts | Empty names accepted');

test('a worker rebuttal after NOT OK starts exactly one same-head review across restart', async () => {
  const comments = [priorRejection()];
  const { dispatcher, dispatch, event, file, jobs, finish, forge } = await replay(
    pull(original),
    pull(original),
    2,
    () => comments,
  );
  ctx.clock += 2000;
  comments.push(prComment(rebuttal()));
  const before = await roundMetrics(dispatcher, event);
  await finish();
  await dispatcher.tick();
  assert.equal(await roundMetrics(dispatcher, event), before + 1);
  const reviews = (store) => store.list().filter((job) => job.event.type === 'ci.success');
  assert.equal(reviews(jobs).length, 1);
  assert.equal(reviews(jobs)[0].event.ci.commit_sha, original);
  assert.equal(
    jobs.list().some((job) => job.failure_escalation),
    false,
  );
  assert.equal(jobs.list().find((job) => job.round_without_commit).result, 'no_delivery');
  assert.match(starts().at(-1).body.initial_message.content[0].text, /comment #8/);
  ctx.clock += 2000;
  await finish();
  assert.equal(reviews(jobs)[0].verdict_retry, undefined);
  assert.ok(commentsOf(forge).some((text) => /without a fresh verdict/.test(text)));

  // Old ordinary jobs expire, but the dedicated same-head claim survives pruning and reload.
  ctx.clock += 31 * 24 * 60 * 60 * 1000;
  await jobs.persist(ctx.clock);
  const disk = new JobStore(file);
  await disk.load();
  assert.equal(
    disk.list().some((job) => job.round_without_commit),
    false,
  );
  assert.equal(reviews(disk).length, 1);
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
  [
    'edited old',
    () => ({ ...prComment(rebuttal(), 'openhands', ctx.clock - 3000), updated_at: new Date(ctx.clock).toISOString() }),
    original,
  ],
  ['unauthorized', () => prComment(rebuttal(), 'someone-else'), original],
  ['wrong head', () => prComment(rebuttal(changed)), original],
  ['bare claim', () => prComment(rebuttal().replace(/Evidence:.*/, 'Evidence: tests pass')), original],
  ['unrelated', () => prComment(rebuttal().replace('No change needed', 'Status update')), original],
  [
    'unrelated finding',
    () => prComment(rebuttal().replace('Empty names accepted', 'Unexpected numeric value')),
    original,
  ],
  ['old head after advancement', () => prComment(rebuttal()), changed],
]) {
  test(`${name} does not start a same-head review`, async () => {
    const comments = [priorRejection(head)];
    const { jobs, finish } = await replay(pull(head), pull(head), 2, () => comments);
    ctx.clock += 2000;
    comments.push(evidence());
    await finish();
    assert.equal(
      jobs.list().some((job) => job.event.type === 'ci.success'),
      false,
    );
    assert.ok(jobs.list().some((job) => job.failure_escalation));
  });
}

test('fresh verdict delivery requires the recorded reviewer and exact reviewed head', async () => {
  const comments = [];
  const nativeReviews = [];
  const { dispatcher } = await replay(
    pull(original),
    pull(original),
    2,
    () => comments,
    () => nativeReviews,
    'both',
  );
  const started = ctx.clock;
  ctx.clock += 2000;
  const job = {
    started,
    finished: ctx.clock,
    same_head_reviewer: 'reviewer',
    event: { repository: { full_name: 'owner/hello' }, pull_request: { number: 34 }, ci: { commit_sha: original } },
  };
  const checked = dispatcher.deliveryCheck;
  const verdict = (sha, login = 'reviewer') =>
    prComment(
      '## Verdict: OK\n' +
        (sha ? 'Reviewed head: ' + sha + '\n' : '') +
        'The acceptance criteria and targeted tests have been checked. '.repeat(5),
      login,
    );
  comments.push(verdict(undefined), verdict(changed));
  assert.equal(await checked.hasFreshVerdict(job), false);
  comments.push(verdict(original, 'unassigned'));
  nativeReviews.push({
    id: 1,
    user: { login: 'unassigned' },
    commit_id: original,
    state: 'APPROVED',
    submitted_at: new Date(ctx.clock).toISOString(),
  });
  assert.equal(await checked.hasFreshVerdict(job), false);
  comments.push(verdict(original, 'Reviewer'));
  assert.equal(await checked.hasFreshVerdict(job), true);
  comments.length = 0;
  nativeReviews.push({ ...nativeReviews[0], id: 2, user: { login: 'Reviewer' } });
  assert.equal(await checked.hasFreshVerdict(job), true);
  assert.equal(await checked.hasFreshVerdict({ ...job, same_head_reviewer: undefined }), false);
});

test('native rejection from the second configured reviewer uses its own same-head route', async () => {
  const comments = [];
  const submitted = new Date(ctx.clock).toISOString();
  const nativeReviews = [
    { id: 21, user: { login: 'reviewer-one' }, commit_id: original, state: 'APPROVED', submitted_at: submitted },
    {
      id: 22,
      user: { login: 'reviewer-two' },
      commit_id: original,
      state: 'REQUEST_CHANGES',
      submitted_at: submitted,
      body: '## Verdict: NOT OK\nBlocking finding: src/parser.ts | Empty names accepted',
    },
  ];
  const opts = {
    env: {
      AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL,REVIEWER_TOKEN,REVIEWER2_TOKEN',
      REVIEWER_TOKEN: 'test-review-one',
      REVIEWER2_TOKEN: 'test-review-two',
    },
    reviewers: { 'test-review-one': 'reviewer-one', 'test-review-two': 'reviewer-two' },
    routes: {
      'ci:success': { profile: ESCALATE, tier: 'free', on: 'ci_success', forgejo_token_secret: 'REVIEWER_TOKEN' },
      'ci:success-second': {
        profile: ESCALATE,
        tier: 'free',
        on: 'ci_success',
        forgejo_token_secret: 'REVIEWER2_TOKEN',
      },
    },
    review: { id: 22, reviewer: 'reviewer-two', commit: original },
  };
  const { dispatcher, jobs, finish } = await replay(
    pull(original),
    pull(original),
    2,
    () => comments,
    () => nativeReviews,
    'review',
    opts,
  );
  ctx.clock += 2000;
  comments.push(prComment(rebuttal()));
  await finish();
  await dispatcher.tick();
  const reviews = jobs.list().filter((job) => job.event.same_head_review);
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].label, 'ci:success-second');
  assert.equal(reviews[0].event.ci.commit_sha, original);
  assert.equal(reviews[0].same_head_reviewer, 'reviewer-two');
  assert.equal(
    jobs.list().some((job) => job.failure_escalation),
    false,
  );
});
