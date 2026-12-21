// @ts-nocheck
// The conflict round limit CONFLICT_ROUNDS: config, default and validation.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { buildStatus } from '#src/server/status.js';
import {
  API,
  afterDelay,
  build,
  buildBranches,
  commentsOf,
  ctx,
  env,
  event,
  movedEvent,
  noReview,
  prEvent,
  pull,
  TIP,
  updates,
  withBranches,
} from './helpers/direct.ts';

test('CONFLICT_ROUNDS defaults to 2 conflict rounds per issue', () => {
  assert.equal(loadConfig(env({})).conflictRounds, 2);
});

test('CONFLICT_ROUNDS=5 gives 5 conflict rounds per issue', () => {
  assert.equal(loadConfig(env({ CONFLICT_ROUNDS: '5' })).conflictRounds, 5);
});

test('CONFLICT_ROUNDS of 0, 101 or text is rejected', () => {
  for (const value of ['0', '101', 'abc']) {
    assert.throws(
      () => loadConfig(env({ CONFLICT_ROUNDS: value })),
      /CONFLICT_ROUNDS must be an integer between 1 and 100/,
    );
  }
});

const conflictEvent = () =>
  prEvent([], {
    type: 'pull_request.conflict',
    label: 'pr:conflict',
    label_event: false,
    base_sha: TIP,
    sender: { login: 'openhands' },
  });

async function finishRound(dispatcher, jobs, event) {
  assert.equal((await dispatcher.enqueue(event)).status, 'queued');
  await dispatcher.tick();
  const job = jobs.list().at(-1);
  assert.equal(job.status, 'running');
  ctx.states[job.conversation_id] = 'finished';
  await dispatcher.tick();
  assert.equal(job.status, 'done');
}

test('a conflict round starts after the only allowed fix round has finished', async () => {
  const { dispatcher, jobs } = await build(withBranches({ MAX_ROUNDS: '1' }));
  await finishRound(dispatcher, jobs, prEvent());
  await finishRound(dispatcher, jobs, conflictEvent());
  assert.equal(dispatcher.rounds(prEvent()), 1);
  assert.equal(dispatcher.conflictRoundsOf(prEvent()), 1);
});

test('a fix round starts after both allowed conflict rounds have finished', async () => {
  const { dispatcher, jobs } = await build(withBranches());
  await finishRound(dispatcher, jobs, conflictEvent());
  await finishRound(dispatcher, jobs, conflictEvent());
  assert.equal(dispatcher.conflictRoundsOf(prEvent()), 2);
  assert.equal((await dispatcher.enqueue(conflictEvent())).status, 'rounds_exceeded');
  await finishRound(dispatcher, jobs, prEvent());
  assert.equal(dispatcher.rounds(prEvent()), 1);
});

test('the scheduler refuses a deferred conflict round when its own budget is used up', async () => {
  const { dispatcher, jobs } = await build(withBranches({ CONFLICT_ROUNDS: '1' }));
  await finishRound(dispatcher, jobs, conflictEvent());
  const event = conflictEvent();
  const deferred = jobs.add({
    key: dispatcher.issueKey(event) + ':' + event.label,
    label: event.label,
    event,
    status: 'waiting',
    waiting_for_run: true,
    created: ctx.clock,
  });
  assert.equal(await dispatcher.scheduler.releaseDeferred(deferred, ctx.clock), true);
  assert.ok(!jobs.list().includes(deferred));
});

test('a human action on the pull request resets its conflict rounds', async () => {
  const { dispatcher, jobs } = await build(withBranches({ HUMAN_LOGIN: 'marcel' }));
  await finishRound(dispatcher, jobs, conflictEvent());
  assert.equal(dispatcher.conflictRoundsOf(prEvent()), 1);
  assert.equal((await dispatcher.enqueue(prEvent([], { sender: { login: 'Marcel' } }))).status, 'queued');
  assert.equal(dispatcher.conflictRoundsOf(prEvent()), 0);
});
test('the branch refresher admits CONFLICT_ROUNDS conflict rounds for distinct tips, whatever MAX_ROUNDS is, and refuses the next', async () => {
  const { dispatcher, jobs } = await build(withBranches({ MAX_ROUNDS: '5' }));
  const admitted = [];
  for (const tip of ['aaaaaaaa11', 'bbbbbbbb22', 'cccccccc33']) {
    const started = await dispatcher.branchRefresher.startConflictRound(prEvent(), tip);
    admitted.push(started);
    if (started) {
      const job = jobs.list().at(-1);
      job.started = ctx.clock;
      job.status = 'done';
    }
  }
  assert.deepEqual(admitted, [true, true, false]);
  assert.equal(dispatcher.conflictRoundsOf(prEvent()), 2);
  assert.equal(dispatcher.rounds(prEvent()), 0);
});

test('a third conflicting rebase on a moved default branch calls a human instead of starting a round', async () => {
  const { config, dispatcher, jobs, forgejo } = await buildBranches([pull(34)], {
    ...noReview(34),
    ['POST ' + API + '/pulls/34/update']: { __status: 409 },
    ['GET ' + API + '/labels']: [{ id: 9, name: 'ai:blocked' }],
    ['GET ' + API + '/issues/34/labels']: [],
    ['GET ' + API + '/pulls/34']: pull(34),
    ['POST ' + API + '/issues/34/labels']: {},
    ['POST ' + API + '/issues/34/comments']: {},
  });
  const tips = ['aaaaaaaa11', 'bbbbbbbb22', 'cccccccc33'];
  const conflictJobs = () => jobs.list().filter((job) => job.label === 'pr:conflict');
  for (const [index, tip] of tips.entries()) {
    ctx.clock += config.branchUpdateMinIntervalMs;
    dispatcher.branchRefresher.onMainMoved(movedEvent(tip));
    await afterDelay(dispatcher);
    assert.equal(updates(forgejo).length, index + 1);
    assert.deepEqual(
      conflictJobs().map((job) => job.event.base_sha),
      tips.slice(0, Math.min(index + 1, 2)),
    );
    if (index < 2) {
      await dispatcher.tick();
      await dispatcher.tick();
      const job = conflictJobs().at(-1);
      assert.equal(job.status, 'running');
      ctx.states[job.conversation_id] = 'finished';
      await dispatcher.tick();
      assert.equal(job.status, 'done');
    }
  }
  const labelWrite = forgejo.calls.find((call) => call.method === 'POST' && call.path === API + '/issues/34/labels');
  assert.deepEqual(labelWrite?.body, { labels: [9] });
  assert.match(commentsOf(forgejo).at(-1), /CONFLICT_ROUNDS=2 is used up/);
});

test('status distinguishes fix exhaustion from conflict exhaustion without counting conflicts as fixes', async () => {
  const { config, jobs } = await build(withBranches({ MAX_ROUNDS: '1', CONFLICT_ROUNDS: '2' }));
  const add = (issue, label, n, merged = false) =>
    jobs.add({
      key: 'owner/hello#' + issue + ':' + label + ':' + n,
      label,
      status: 'done',
      created: ctx.clock - 200 + n,
      started: ctx.clock - 100 + n,
      event: event(label, issue),
      ...(merged ? { merged_at: ctx.clock, merged_by: 'agent' } : {}),
    });

  add(1, 'ai:changes', 1, true);
  for (const issue of [1, 2]) {
    add(issue, 'pr:conflict', 2);
    add(issue, 'pr:conflict', 3);
  }

  const status = buildStatus({ config, jobs, now: ctx.clock });
  const row = (issue) => status.issues.find((entry) => entry.issue === 'owner/hello#' + issue);
  assert.equal(row(1).rounds, 1);
  assert.equal(row(1).state, 'rounds used up (1/1)');
  assert.equal(row(2).rounds, 0);
  assert.equal(row(2).state, 'conflict rounds used up (2/2)');
  assert.equal(status.summary['owner/hello'].last_7_days.rounds_per_merged, 1);
});

test('status shows conflict exhaustion after a started conflict run fails', async () => {
  const { config, jobs } = await build(withBranches({ MAX_ROUNDS: '1', CONFLICT_ROUNDS: '2' }));
  jobs.add({
    key: 'owner/hello#3:pr:conflict:1',
    label: 'pr:conflict',
    status: 'done',
    created: ctx.clock - 3,
    started: ctx.clock - 2,
    event: event('pr:conflict', 3),
  });
  jobs.add({
    key: 'owner/hello#3:pr:conflict:2',
    label: 'pr:conflict',
    status: 'failed',
    result: 'provider error',
    created: ctx.clock - 1,
    started: ctx.clock,
    event: event('pr:conflict', 3),
  });
  const status = buildStatus({ config, jobs, now: ctx.clock });
  const row = status.issues.find((entry) => entry.issue === 'owner/hello#3');
  assert.equal(row.state, 'conflict rounds used up (2/2)');
});

test('status preserves a failed fix run at the fix limit when conflict rounds remain', async () => {
  const { config, jobs } = await build(withBranches({ MAX_ROUNDS: '1', CONFLICT_ROUNDS: '2' }));
  jobs.add({
    key: 'owner/hello#4:ai:changes:1',
    label: 'ai:changes',
    status: 'failed',
    created: ctx.clock - 1,
    started: ctx.clock,
    event: event('ai:changes', 4),
  });
  const status = buildStatus({ config, jobs, now: ctx.clock });
  const row = status.issues.find((entry) => entry.issue === 'owner/hello#4');
  assert.equal(row.rounds, 1);
  assert.equal(row.state, 'follow-up round failed');
});

test('a reset fix run stays in the status history but does not spend the displayed fix budget', async () => {
  const { config, jobs } = await build(withBranches({ MAX_ROUNDS: '2' }));
  config.routes.set('ci:failure', { ...config.routes.get('ai:changes'), kind: 'ci_failure' });
  const issue = 'owner/hello#1';
  for (const [i, label] of ['ai:changes', 'ci:failure'].entries()) {
    jobs.add({
      key: `${issue}:${label}:1`,
      label,
      status: 'done',
      created: ctx.clock - 20 + i,
      started: ctx.clock - 10 + i,
      ...(i === 0 ? { round_reset: true } : {}),
    });
  }
  const row = buildStatus({ config, jobs, now: ctx.clock }).issues.find((entry) => entry.issue === issue);
  assert.equal(row.rounds, 1);
  assert.equal(row.state, 'fix after red CI done, waiting for the next event');
  assert.deepEqual(
    row.runs.map((run) => run.kind),
    ['ci_failure', 'pull_request'],
  );
  assert.ok(JSON.parse(JSON.stringify(row.runs)).every((run) => !Object.hasOwn(run, 'round_reset')));
});

test('status resets both fix and conflict budgets on human takeover without losing run history', async () => {
  const { config, dispatcher, jobs } = await build(withBranches({ MAX_ROUNDS: '1', HUMAN_LOGIN: 'marcel' }));
  const find = () =>
    buildStatus({ config, jobs, now: ctx.clock }).issues.find(
      (entry) => entry.issue === dispatcher.issueKey(prEvent()),
    );
  await finishRound(dispatcher, jobs, conflictEvent());
  ctx.clock += 1000;
  await finishRound(dispatcher, jobs, conflictEvent());
  const afterConflicts = find();
  assert.ok(afterConflicts);
  assert.equal(afterConflicts.rounds, 0);
  assert.equal(afterConflicts.state, 'conflict rounds used up (2/2)');
  ctx.clock += 1000;
  await finishRound(dispatcher, jobs, prEvent());
  const afterFix = find();
  assert.ok(afterFix);
  assert.equal(afterFix.rounds, 1);
  assert.equal(afterFix.state, 'rounds used up (1/1)');
  await dispatcher.humanTookOver(prEvent([], { sender: { login: 'Marcel' } }));
  const after = find();
  assert.ok(after);
  assert.equal(after.rounds, 0);
  assert.equal(after.state, 'follow-up round done, waiting for the next event');
  assert.equal(after.runs.length, 3);
  assert.deepEqual(after.runs, afterFix.runs);
  for (const run of JSON.parse(JSON.stringify(after.runs))) assert.equal(Object.hasOwn(run, 'round_reset'), false);
});

test('status resets the fix budget on human takeover without losing run history', async () => {
  const { config, dispatcher, jobs } = await build(withBranches({ MAX_ROUNDS: '1', HUMAN_LOGIN: 'marcel' }));
  await finishRound(dispatcher, jobs, prEvent());
  const find = () =>
    buildStatus({ config, jobs, now: ctx.clock }).issues.find(
      (entry) => entry.issue === dispatcher.issueKey(prEvent()),
    );
  const before = find();
  assert.ok(before);
  assert.deepEqual(
    before.runs.map((run) => run.kind),
    ['pull_request'],
  );
  assert.equal(before.rounds, 1);
  assert.equal(before.state, 'rounds used up (1/1)');
  await dispatcher.humanTookOver(prEvent([], { sender: { login: 'Marcel' } }));
  const after = find();
  assert.ok(after);
  assert.equal(after.rounds, 0);
  assert.equal(after.state, 'follow-up round done, waiting for the next event');
  assert.deepEqual(after.runs, before.runs);
  for (const run of JSON.parse(JSON.stringify(after.runs))) assert.equal(Object.hasOwn(run, 'round_reset'), false);
});

test('status retains a scope hand-back in history without charging the fix budget', async () => {
  const { config, dispatcher, jobs } = await build(withBranches({ MAX_ROUNDS: '1' }));
  const pr = prEvent();
  await finishRound(dispatcher, jobs, pr);
  const find = () =>
    buildStatus({ config, jobs, now: ctx.clock }).issues.find((entry) => entry.issue === dispatcher.issueKey(pr));
  const before = find();
  assert.ok(before);
  assert.equal(before.rounds, 1);
  assert.equal(before.state, 'rounds used up (1/1)');
  const job = jobs.list().find((entry) => entry.event.pull_request?.number === pr.pull_request.number);
  assert.ok(job);
  job.scopeHandback = true;
  assert.equal(dispatcher.countsAsRound(job), false);
  const after = find();
  assert.ok(after);
  assert.equal(after.rounds, 0);
  assert.equal(after.state, 'follow-up round done, waiting for the next event');
  assert.deepEqual(after.runs, before.runs);
});
