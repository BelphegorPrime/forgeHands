// @ts-nocheck -- shares the deliberately loose direct-mode fixtures.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { collectIdleBlockers } from '../src/agent/idle-blockers.ts';
import { build, ctx, event, repo, starts } from './helpers/direct.ts';

const hour = 3_600_000;
async function setup(extra = {}, sent = []) {
  const instance = await build({ STALL_ALERT_MINUTES: '0', IDLE_ALERT_HOURS: '2', ...extra });
  instance.dispatcher.notifier = {
    wants: (kind) => kind === 'idle',
    notify: (message, repository) => {
      assert.equal(repository, undefined);
      sent.push(message);
    },
  };
  return { ...instance, sent };
}
function add(jobs, number, patch = {}) {
  const label = 'ai:ready';
  return jobs.add({
    key: repo + '#' + number + ':' + label,
    label,
    event: event(label, number),
    status: 'queued',
    created: ctx.clock,
    attempts: 0,
    ...patch,
  });
}
async function persisted(jobs) {
  return JSON.parse(await readFile(jobs.file, 'utf8')).meta.idle_alert;
}
async function ledgerText(jobs) {
  try {
    return await readFile(jobs.file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

test('dispatch resumes the same idle timer over restart, alerts once, and rearms only on an actual start', async () => {
  const first = await setup();
  const initial = ctx.clock;
  const waiting = add(first.jobs, 12, { status: 'waiting', waiting_for: [99], waiting_for_local: [99] });
  await first.dispatcher.tick();
  assert.deepEqual(await persisted(first.jobs), { since: initial, alerted: false });

  const next = await setup({}, first.sent);
  next.dispatcher.reminder.waiting.set(repo + '#99', {
    repository: repo,
    issue: 99,
    pr: null,
    reason: 'needs_answer',
    since: initial,
    title: 'Human response',
  });
  ctx.clock = initial + 2 * hour - 1;
  await next.dispatcher.tick();
  assert.equal(next.dispatcher.idleReporter.idleState().since, initial);
  assert.equal(next.sent.length, 0);
  ctx.clock += 1;
  await next.dispatcher.tick();
  assert.equal(next.sent.length, 1);
  assert.equal(next.sent[0].kind, 'idle');
  assert.match(next.sent[0].text, /dependencies: 1/);
  assert.match(next.sent[0].text, /owner\/hello#99: needs_answer.*https:\/\/forge\.example\/owner\/hello\/issues\/99/);
  assert.deepEqual(await persisted(next.jobs), { since: initial, alerted: true });

  const last = await setup({}, first.sent);
  last.jobs.remove(waiting.id);
  ctx.clock += hour;
  await last.dispatcher.tick();
  assert.deepEqual(await persisted(last.jobs), { since: null, alerted: true });
  add(last.jobs, 13, { status: 'waiting', waiting_for: [100], waiting_for_local: [100] });
  ctx.clock += hour;
  await last.dispatcher.tick();
  ctx.clock += 2 * hour;
  await last.dispatcher.tick();
  assert.equal(last.sent.length, 1, 'a period without waiters is not a real start');

  add(last.jobs, 14);
  ctx.clock += 1;
  await last.dispatcher.tick();
  assert.equal(starts().length, 1);
  assert.equal(await persisted(last.jobs), undefined);
  ctx.clock += 1;
  await last.dispatcher.tick();
  ctx.clock += 2 * hour;
  await last.dispatcher.tick();
  assert.equal(last.sent.length, 2, 'a real start rearms the next period, even if a run is still running');
});

test('idle persists neither a timer nor a notification in dry or disabled mode', async () => {
  for (const extra of [{ DRY_RUN: '1' }, { DRY_RUN: '1', DRY_RUN_REPOS: repo }, { IDLE_ALERT_HOURS: '0' }]) {
    const t = await setup(extra);
    const before = t.jobs.meta.idle_alert;
    add(t.jobs, 12, { status: 'waiting', waiting_for: [99], waiting_for_local: [99] });
    const ledgerBefore = await ledgerText(t.jobs);
    await t.dispatcher.tick();
    ctx.clock += 3 * hour;
    await t.dispatcher.tick();
    assert.equal(t.dispatcher.idleReporter.idleState().reasons.dependencies, 1);
    assert.equal(t.jobs.meta.idle_alert, before);
    assert.equal(await ledgerText(t.jobs), ledgerBefore, 'dry or disabled idle writes no alarm to the ledger');
    assert.deepEqual(t.sent, []);
  }
});

test('a changed idle composition does not rearm the period', async () => {
  const t = await setup();
  const initial = ctx.clock;
  const first = add(t.jobs, 12, { status: 'waiting', waiting_for: [99], waiting_for_local: [99] });
  await t.dispatcher.tick();
  assert.deepEqual(await persisted(t.jobs), { since: initial, alerted: false });
  assert.equal(t.dispatcher.idleReporter.idleState().reasons.dependencies, 1);

  ctx.clock += hour;
  add(t.jobs, 13, { status: 'waiting', waiting_for: [98], waiting_for_local: [98] });
  await t.dispatcher.tick();
  assert.equal(t.dispatcher.idleReporter.idleState().since, initial);
  assert.equal(
    t.dispatcher.idleReporter.idleState().reasons.dependencies,
    2,
    'the composition changed without a start',
  );
  assert.deepEqual(await persisted(t.jobs), { since: initial, alerted: false });

  ctx.clock = initial + 2 * hour - 1;
  await t.dispatcher.tick();
  assert.equal(t.sent.length, 0);
  ctx.clock += 1;
  await t.dispatcher.tick();
  assert.equal(t.sent.length, 1);
  assert.match(t.sent[0].text, /dependencies: 2/);
  assert.deepEqual(await persisted(t.jobs), { since: initial, alerted: true });

  t.jobs.remove(first.id);
  ctx.clock += 1;
  await t.dispatcher.tick();
  assert.equal(t.dispatcher.idleReporter.idleState().since, initial);
  assert.equal(
    t.dispatcher.idleReporter.idleState().reasons.dependencies,
    1,
    'the composition changed again after the send',
  );
  assert.equal(t.sent.length, 1, 'a changed composition after the send does not enqueue a second alert');
  assert.deepEqual(await persisted(t.jobs), { since: initial, alerted: true });
});

test('a direct and a transitive human blocker both appear in the sent message', async () => {
  const t = await setup();
  add(t.jobs, 12, { status: 'waiting', waiting_for: [99], waiting_for_local: [99] });
  add(t.jobs, 13, { status: 'waiting', waiting_for: [100], waiting_for_local: [100] });
  // A pull-request job is not a traversal seed, so #98 is reached only through #13 -> #100 and the forge read for #100.
  add(t.jobs, 100, { status: 'waiting', event: event('ai:ready', 100, { pull_request: { number: 100 } }) });
  t.dispatcher.forge.dependencies = async (repository, number) =>
    repository === repo && number === 100 ? [{ number: 98, state: 'open', dependencyRepository: repo }] : [];
  for (const issue of [99, 98]) {
    t.dispatcher.reminder.waiting.set(repo + '#' + issue, {
      repository: repo,
      issue,
      pr: null,
      reason: 'needs_answer',
      since: ctx.clock,
      title: 'Human response',
    });
  }
  await t.dispatcher.tick();
  ctx.clock += 2 * hour;
  await t.dispatcher.tick();
  assert.equal(t.sent.length, 1);
  assert.match(t.sent[0].text, /dependencies: 2/);
  assert.match(t.sent[0].text, /owner\/hello#98: needs_answer/);
  assert.match(t.sent[0].text, /owner\/hello#99: needs_answer/);

  // Without the #13 -> #100 link, #100 is unreachable and only the direct #99 blocker remains.
  const link = t.jobs.list().find((job) => job.event.issue.number === 13);
  t.jobs.remove(link.id);
  assert.deepEqual(
    (await collectIdleBlockers(t.dispatcher)).map(({ issue }) => issue),
    [99],
  );
});

test('an unfinished idle timer clears when work disappears; a failed write cannot send a notification', async () => {
  const t = await setup();
  const old = add(t.jobs, 12, { status: 'waiting', waiting_for: [99], waiting_for_local: [99] });
  await t.dispatcher.tick();
  t.jobs.remove(old.id);
  ctx.clock += hour;
  await t.dispatcher.tick();
  assert.equal(await persisted(t.jobs), undefined);
  add(t.jobs, 13, { status: 'waiting', waiting_for: [99], waiting_for_local: [99] });
  await t.dispatcher.tick();
  const since = ctx.clock;
  const write = t.jobs.write.bind(t.jobs);
  t.jobs.write = async (now) => {
    if (t.jobs.meta.idle_alert?.alerted) throw new Error('injected claim write failure');
    return write(now);
  };
  ctx.clock += 2 * hour;
  await t.dispatcher.tick();
  assert.deepEqual(t.jobs.meta.idle_alert, { since, alerted: false });
  assert.equal(t.sent.length, 0);
  t.jobs.write = write;
  await t.dispatcher.tick();
  assert.equal(t.sent.length, 1);
  assert.deepEqual(await persisted(t.jobs), { since, alerted: true });
});

test('old and malformed idle-alert ledger records are ignored without rejecting the ledger', async () => {
  const t = await setup();
  await t.jobs.persist(ctx.clock);
  const base = JSON.parse(await readFile(t.jobs.file, 'utf8'));
  for (const record of [
    undefined,
    [],
    {},
    { since: -1, alerted: true },
    { since: 0.1, alerted: true },
    { since: null, alerted: 'yes' },
  ]) {
    await writeFile(t.jobs.file, JSON.stringify({ ...base, meta: { idle_alert: record } }));
    const next = await setup();
    assert.equal(next.jobs.meta.idle_alert, undefined);
  }
  await writeFile(t.jobs.file, JSON.stringify({ ...base, meta: { idle_alert: { since: 0, alerted: false } } }));
  assert.deepEqual((await setup()).jobs.meta.idle_alert, { since: 0, alerted: false });
});
