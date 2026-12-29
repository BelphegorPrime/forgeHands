// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The summary per tier, closed issues on the status page and the closed-ticket sweep.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { metrics as tierMetrics } from '#src/metrics.js';
import { buildStatus, renderStatus } from '#src/server/status.js';
import {
  API,
  build,
  buildBranches,
  closedEvent,
  closedSetup,
  ctx,
  event,
  issue,
  prEvent,
  repo,
  TIER_DAY,
  tierEnv,
  tierJob,
} from './helpers/direct.ts';

test('the summary counts runs per repository, tier, reason and window, on the tier a run really ran on', async () => {
  const { config, jobs } = await build(tierEnv());
  tierJob(jobs, 1, 'ai:ready', 'failed', { result: 'max_iterations' });
  tierJob(jobs, 2, 'ai:ready', 'failed', { result: 'error' });
  tierJob(jobs, 3, 'ai:ready', 'failed', { result: 'paused' });
  tierJob(jobs, 4, 'ai:ready', 'done', { result: 'finished', merged_at: ctx.clock });
  tierJob(jobs, 5, 'ai:ready', 'done', { result: 'finished' });
  tierJob(jobs, 6, 'ai:ready', 'failed', {
    result: 'stuck',
    started: ctx.clock - 10 * TIER_DAY,
    created: ctx.clock - 10 * TIER_DAY,
  }); // only in the 30 day window
  tierJob(jobs, 7, 'ai:ready', 'done', { result: 'finished', fell_back: 'ai:strong' }); // ran on the strong tier
  tierJob(jobs, 8, 'ai:changes', 'done', { result: 'finished', escalated: true }); // a follow-up round, escalated to the strong tier
  tierJob(jobs, 9, 'ai:ready', 'failed', { result: 'timeout', split_at: ctx.clock });
  const { tiers } = buildStatus({ config, jobs, now: ctx.clock }).summary[repo];
  assert.deepEqual(Object.keys(tiers).sort(), ['cheap', 'strong']);
  const week = tiers.cheap.last_7_days;
  assert.equal(week.started, 6);
  assert.equal(week.finished, 2);
  assert.deepEqual(week.failed, { max_iterations: 1, error: 1, stuck: 0, timeout: 1, no_delivery: 0, other: 1 });
  assert.equal(week.split, 1);
  assert.equal(week.worker_runs_finished, 2);
  assert.equal(week.worker_runs_merged, 1);
  assert.equal(week.merged_share, 0.5);
  assert.equal(tiers.cheap.last_30_days.failed.stuck, 1);
  assert.equal(tiers.cheap.last_30_days.started, 7);
  assert.equal(tiers.strong.last_7_days.started, 2);
  assert.equal(tiers.strong.last_7_days.fell_back, 1);
  assert.equal(tiers.strong.last_7_days.escalated, 1);
  assert.equal(tiers.cheap.last_7_days.fell_back, 0);
  assert.equal(
    buildStatus({ config, jobs, now: ctx.clock }).summary[repo].last_7_days.merged,
    1,
    'the existing fields stay as they were',
  );
});

test('the status page shows the tier table; an empty ledger shows none and breaks nothing', async () => {
  const { config, jobs } = await build(tierEnv());
  const empty = buildStatus({ config, jobs, now: ctx.clock });
  assert.deepEqual(empty.summary[repo].tiers, {});
  assert.doesNotMatch(renderStatus(empty), /Runs per tier/);
  tierJob(jobs, 1, 'ai:ready', 'failed', { result: 'max_iterations' });
  tierJob(jobs, 2, 'ai:ready', 'done', { result: 'finished', merged_at: ctx.clock });
  const html = renderStatus(buildStatus({ config, jobs, now: ctx.clock }));
  assert.match(html, /<h2>Runs per tier<\/h2>/);
  assert.match(html, /<td>cheap<\/td><td>last 7 days<\/td><td>2<\/td><td>1<\/td><td>1<\/td>/);
  assert.match(html, /100% \(1\/1\)/);
});

test('forgehands_tier_runs_total counts ended runs per repository, tier and result', async () => {
  tierMetrics.reset();
  const { dispatcher, jobs } = await build(tierEnv());
  await dispatcher.enqueue(event('ai:ready', 1));
  await dispatcher.tick();
  ctx.states[jobs.list()[0].conversation_id] = 'error';
  ctx.clock += 1000;
  await dispatcher.tick();
  const text = tierMetrics.render();
  assert.match(text, /# TYPE forgehands_tier_runs_total counter/);
  assert.match(text, /^forgehands_tier_runs_total\{repository="owner\/hello",result="error",tier="cheap"\} 1$/m);
});

test('a closed event marks the issue; the page and the json show it as closed, never as waiting for a human or failed', async () => {
  const { config, jobs, dispatcher, add } = await closedSetup();
  add(1, 'ai:ready', 'failed', { result: 'error' });
  add(2, 'ai:ready', 'failed', { result: 'error' });
  const waitingEntry = (issue) => ({ repository: repo, issue, pr: 30 + issue, since: ctx.clock, reason: 'approved' });
  const before = buildStatus({ config, jobs, now: ctx.clock, waiting: [waitingEntry(1), waitingEntry(2)] });
  assert.equal(before.waiting_for_human.length, 2);
  await dispatcher.onClosed(closedEvent(1));
  assert.equal(jobs.list().find((job) => job.key.startsWith('owner/hello#1:')).archived_view, true);
  const status = buildStatus({ config, jobs, now: ctx.clock, waiting: [waitingEntry(1), waitingEntry(2)] });
  const one = status.issues.find((entry) => entry.issue === 'owner/hello#1');
  assert.equal(one.closed, true);
  assert.equal(one.state, 'closed');
  assert.equal(status.issues.find((entry) => entry.issue === 'owner/hello#2').closed, undefined);
  assert.deepEqual(
    status.waiting_for_human.map((entry) => entry.issue),
    [2],
  );
  const html = renderStatus(status);
  assert.match(html, /<details><summary>Closed \(1\)<\/summary>/);
  assert.match(html.split('<details>')[1], /owner\/hello#1/);
  assert.doesNotMatch(html.split('<details>')[0], /owner\/hello#1<\/td>/);
  assert.deepEqual(
    status.summary[repo].last_7_days,
    before.summary[repo].last_7_days,
    'the counts for work do not change',
  );
});

test('a running job keeps its issue open on the page when the issue is closed', async () => {
  const { config, jobs, dispatcher, add } = await closedSetup();
  add(1, 'ai:ready', 'running', { conversation_id: 'c1' });
  await dispatcher.onClosed(closedEvent(1));
  assert.equal(buildStatus({ config, jobs, now: ctx.clock }).issues[0].closed, undefined);
});

test('the sweep marks tickets the forge reports closed, leaves open ones, and a forge error changes nothing', async () => {
  const { jobs, dispatcher, add } = await closedSetup({
    ['GET ' + API + '/issues/1']: issue(1, 'closed'),
    ['GET ' + API + '/issues/2']: issue(2, 'open'),
    ['GET ' + API + '/issues/3']: { __status: 404 }, // the read fails
  });
  add(1, 'ai:ready', 'failed', { result: 'error' });
  add(2, 'ai:ready', 'failed', { result: 'max_iterations' });
  add(3, 'ai:ready', 'failed', { result: 'error' });
  add(4, 'ai:ready', 'done', { result: 'finished' }); // fine, not looked at
  assert.equal(await dispatcher.ticketCleanup.sweepClosed(ctx.clock), true);
  const marked = (number) => jobs.list().find((job) => job.key.startsWith('owner/hello#' + number + ':')).archived_view;
  assert.deepEqual([1, 2, 3, 4].map(marked), [true, undefined, undefined, undefined]);
  assert.equal(await dispatcher.ticketCleanup.sweepClosed(ctx.clock + 1000), false, 'once a day');
});

test('the sweep reads at most 20 issues per pass and the next pass goes on', async () => {
  const routes = {};
  for (let n = 1; n <= 25; n++) routes['GET ' + API + '/issues/' + n] = issue(n, 'closed');
  const { jobs, dispatcher, add } = await closedSetup(routes);
  for (let n = 1; n <= 25; n++) add(n, 'ai:ready', 'failed', { result: 'error' });
  await dispatcher.ticketCleanup.sweepClosed(ctx.clock);
  assert.equal(jobs.list().filter((job) => job.archived_view).length, 20);
  await dispatcher.ticketCleanup.sweepClosed(ctx.clock + 3600000);
  assert.equal(jobs.list().filter((job) => job.archived_view).length, 25);
});

test('the sweep runs with the pass at start and does nothing without forge access', async () => {
  const { jobs, dispatcher, add } = await closedSetup({ ['GET ' + API + '/issues/1']: issue(1, 'closed') });
  add(1, 'ai:ready', 'failed', { result: 'error' });
  await dispatcher.tick();
  assert.equal(jobs.list()[0].archived_view, true);
  const offline = await closedSetup();
  offline.dispatcher.config = { ...offline.config, forgeAccess: null };
  offline.add(1, 'ai:ready', 'failed', { result: 'error' });
  assert.equal(await offline.dispatcher.ticketCleanup.sweepClosed(ctx.clock), false);
});

async function seedConflictSweepSetup() {
  const routes = {
    ['GET ' + API + '/issues/26']: issue(26, 'closed'),
    ['GET ' + API + '/issues/27']: issue(27, 'closed'),
    ['GET ' + API + '/issues/34/labels']: [],
  };
  const { config, jobs, forgejo, dispatcher } = await buildBranches([], routes, { HUMAN_LOGIN: 'marcel' });
  assert.equal(config.conflictRounds, 2);

  const seedEvent26 = prEvent();
  const seedEvent27 = event('pr:conflict', 27);

  const base26 = dispatcher.issueKey(seedEvent26) + ':pr:conflict:';
  const base27 = dispatcher.issueKey(seedEvent27) + ':pr:conflict:';

  const resetJobs = [
    jobs.add({
      key: base26 + '1',
      label: 'pr:conflict',
      status: 'done',
      created: ctx.clock - 3,
      started: ctx.clock - 2,
      event: seedEvent26,
    }),
    jobs.add({
      key: base26 + '2',
      label: 'pr:conflict',
      status: 'done',
      created: ctx.clock - 3,
      started: ctx.clock - 2,
      event: seedEvent26,
    }),
  ];

  const controlJobs = [
    jobs.add({
      key: base27 + '1',
      label: 'pr:conflict',
      status: 'done',
      created: ctx.clock - 3,
      started: ctx.clock - 2,
      event: seedEvent27,
    }),
    jobs.add({
      key: base27 + '2',
      label: 'pr:conflict',
      status: 'done',
      created: ctx.clock - 3,
      started: ctx.clock - 2,
      event: seedEvent27,
    }),
  ];

  return { jobs, dispatcher, forgejo, resetJobs, controlJobs, resetNumber: 26, controlNumber: 27 };
}

test('sweep fixture seeds two exhausted conflict histories', async () => {
  const { dispatcher, resetNumber, controlNumber, resetJobs, controlJobs } = await seedConflictSweepSetup();
  assert.equal(resetNumber, 26);
  assert.equal(controlNumber, 27);

  for (const [issueKey, jobs] of [
    [dispatcher.issueKey(prEvent()), resetJobs],
    [dispatcher.issueKey(event('pr:conflict', 27)), controlJobs],
  ] as const) {
    assert.equal(jobs.length, 2);
    for (const [index, job] of jobs.entries()) {
      assert.equal(job.key, `${issueKey}:pr:conflict:${index + 1}`);
      assert.equal(job.status, 'done');
      assert.equal(job.label, 'pr:conflict');
      assert.equal(job.created, ctx.clock - 3);
      assert.equal(job.started, ctx.clock - 2);
      assert.equal(job.round_reset, undefined);
      assert.equal(job.archived_view, undefined);
    }
  }
});

async function resetConflictSweepSetup() {
  const setup = await seedConflictSweepSetup();
  await setup.dispatcher.humanTookOver(prEvent([], { sender: { login: 'marcel' } }));
  return setup;
}

test('human takeover resets only the linked conflict history', async () => {
  const { resetJobs, controlJobs } = await resetConflictSweepSetup();
  for (const job of resetJobs) {
    assert.equal(job.round_reset, true, '#26 job should have round_reset=true');
  }
  for (const job of controlJobs) {
    assert.equal(job.round_reset, undefined, '#27 job should have round_reset=undefined');
  }
});

test('the closed-ticket sweep ignores conflict rounds reset by a human', async () => {
  const { dispatcher, forgejo, resetJobs, controlJobs, resetNumber, controlNumber } = await resetConflictSweepSetup();
  assert.ok(resetJobs.every((job) => job.round_reset === true));
  assert.ok(controlJobs.every((job) => job.round_reset === undefined));

  const before = forgejo.calls.length;
  assert.equal(await dispatcher.ticketCleanup.sweepClosed(ctx.clock), true);
  const issueReads = (number) =>
    forgejo.calls.slice(before).filter(({ method, path }) => method === 'GET' && path === API + '/issues/' + number);
  assert.equal(issueReads(resetNumber).length, 0, 'reset history alone must not trigger an issue read');
  assert.equal(issueReads(controlNumber).length, 1, 'unreset exhaustion must still trigger the sweep');
  assert.ok(resetJobs.every((job) => job.archived_view === undefined));
  assert.ok(controlJobs.every((job) => job.archived_view === true));
});

test('the closed-ticket sweep ignores reset fix rounds but still checks failed or waiting tickets', async () => {
  const cases = [
    { number: 31, status: 'done', reset: true, checked: false },
    { number: 32, status: 'done', reset: false, checked: true },
    { number: 33, status: 'failed', reset: true, checked: true },
    { number: 34, status: 'waiting', reset: true, checked: true },
  ];
  const issuePath = (number) => API + '/issues/' + number;
  const routes = Object.fromEntries(cases.map(({ number }) => ['GET ' + issuePath(number), issue(number, 'closed')]));
  const { config, dispatcher, forgejo, jobs } = await buildBranches([], routes, { MAX_ROUNDS: '1' });
  assert.equal(config.routes.get('ai:changes')?.kind, 'pull_request');

  const seeded = cases.map(({ number, status, reset }) => {
    const seed = prEvent([], { issue: event('ai:changes', number).issue });
    return jobs.add({
      key: dispatcher.issueKey(seed) + ':ai:changes:1',
      label: 'ai:changes',
      status,
      created: ctx.clock - 3,
      started: ctx.clock - 2,
      event: seed,
      ...(reset ? { round_reset: true } : {}),
    });
  });

  const before = forgejo.calls.length;
  assert.equal(await dispatcher.ticketCleanup.sweepClosed(ctx.clock), true);
  const calls = forgejo.calls.slice(before);
  for (const [index, { number, status, checked }] of cases.entries()) {
    const reads = calls.filter(({ method, path }) => method === 'GET' && path === issuePath(number));
    assert.equal(reads.length, checked ? 1 : 0, 'issue GET for #' + number + ' (' + status + ')');
    assert.equal(seeded[index].archived_view, checked ? true : undefined, 'closed flag for #' + number);
  }
});

test('closing an issue terminalizes pending jobs without touching running or unrelated jobs', async () => {
  const { dispatcher, add, jobs } = await closedSetup();
  add(1, 'ai:plan', 'waiting', { waiting_for: [4], waiting_for_files: ['src/a.ts'] });
  add(1, 'ai:ready', 'queued');
  add(1, 'ai:changes', 'running', { conversation_id: 'c1' });
  add(2, 'ai:plan', 'waiting', { waiting_for: [4] });
  const pending = jobs.list().filter((job) => job.key.startsWith(repo + '#1:') && job.status !== 'running');
  const untouched = jobs.list().filter((job) => !pending.includes(job));
  const before = untouched.map((job) => structuredClone(job));
  await dispatcher.onClosed(closedEvent(1));
  for (const job of pending) {
    assert.equal(job.status, 'deleted');
    assert.equal(job.archived_view, true);
    assert.equal(job.finished, ctx.clock);
    assert.equal(job.waiting_for, undefined);
    assert.equal(job.waiting_for_files, undefined);
  }
  // The close observation may add closed_seen_at to the newest job of the ticket.
  for (const [index, job] of untouched.entries()) {
    const { closed_seen_at, ...rest } = job;
    assert.deepEqual(rest, before[index]);
  }
  assert.equal(await dispatcher.ticketCleanup.markClosed(repo + '#1'), false);
});

test('the closed-ticket sweep recovers previously archived waiting jobs, but does not drop open tickets', async () => {
  const { dispatcher, add, jobs } = await closedSetup({
    ['GET ' + API + '/issues/1']: issue(1, 'closed'),
    ['GET ' + API + '/issues/2']: issue(2, 'open'),
  });
  add(1, 'ai:plan', 'waiting', { archived_view: true, waiting_for: [4] });
  add(2, 'ai:plan', 'waiting', { waiting_for: [4] });
  assert.equal(await dispatcher.ticketCleanup.sweepClosed(ctx.clock), true);
  assert.equal(jobs.list().find((job) => job.key.startsWith(repo + '#1:')).status, 'deleted');
  assert.equal(jobs.list().find((job) => job.key.startsWith(repo + '#2:')).status, 'waiting');
});
