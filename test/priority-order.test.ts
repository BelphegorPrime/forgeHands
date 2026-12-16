// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The whole order of a repository's startable jobs, end to end (#249): begun work, label priority with aging and inheritance,
// the root of the chain, the own number, then the queue time. The REPO_WEIGHTS shares stay the same with priorities on.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import { buildQueue, ctx, env, event, fakeApi, quiet, startOrder } from './helpers/direct.ts';

const HOUR = 3600000;
const T = 1_000_000;
const REPO = { full_name: 'o/a', clone_url: 'https://forge.example/o/a.git', default_branch: 'main' };

// A label snapshot or label change as the forge delivers it, through the dispatcher (recordLabels).
const delivery = (action, number, labels, login) => ({
  action,
  repository: { full_name: 'o/a' },
  issue: { number, labels: labels.map((name) => ({ name })) },
  sender: { login },
});
const seen = (dispatcher, number, labels, action, login) =>
  dispatcher.recordLabels(delivery(action, number, labels, login), new Set(['o/a']));

// A queue of o/a tickets with their own `created` times, one start at a time.
async function queueAt(extra, tickets) {
  const config = loadConfig(
    env({ ALLOWED_REPOS: 'o/a', HUMAN_LOGIN: 'marcel', MAX_CONCURRENT: '1', MAX_RUNS_PER_HOUR: '1000', ...extra }),
  );
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  for (const [number, created] of tickets) {
    jobs.add({
      key: 'o/a#' + number + ':ai:ready',
      label: 'ai:ready',
      event: event('ai:ready', number, { repository: REPO }),
      status: 'queued',
      created,
    });
  }
  return { jobs, dispatcher: createDispatcher(config, jobs, fakeApi(), quiet, () => ctx.clock) };
}

// A ticket held back by open dependencies (`waitingFor`), optionally with a priority label set by HUMAN_LOGIN.
function waiting(jobs, number, waitingFor, created, label) {
  jobs.add({
    key: 'o/a#' + number + ':ai:ready',
    label: 'ai:ready',
    event: event('ai:ready', number, { repository: REPO }),
    status: 'waiting',
    waiting_for: waitingFor,
    created,
  });
  if (label) {
    jobs.setLabels('o/a#' + number, [label]);
    jobs.setPrioritySetter('o/a#' + number, label, 'marcel');
  }
}

// The forge reports these open dependencies; every other forge call goes to the usual fake.
const forgeSays = (open) => async (url, request) => {
  const match = new URL(url).pathname.match(/\/issues\/(\d+)\/dependencies$/);
  if (request.method === 'GET' && match)
    return {
      ok: true,
      status: 200,
      json: async () => (open[match[1]] ?? []).map((number) => ({ number, state: 'open' })),
    };
  return fakeApi()(url, request);
};

test('a bug ticket created after ten routine tickets starts first', async () => {
  const tickets = Array.from({ length: 10 }, (_, i) => ['o/a', i + 1]);
  const { jobs, dispatcher } = await buildQueue(
    { ALLOWED_REPOS: 'o/a', HUMAN_LOGIN: 'marcel', PRIORITY_LABELS: '{"bug":30}' },
    tickets,
  );
  // The ticket arrives after the ten; its label comes in a label-change delivery after a known snapshot.
  const late = event('ai:ready', 11, { repository: REPO });
  jobs.add({ key: 'o/a#11:ai:ready', label: 'ai:ready', event: late, status: 'queued', created: ctx.clock + 100 });
  seen(dispatcher, 11, [], 'opened', 'openhands');
  seen(dispatcher, 11, ['bug'], 'label_updated', 'marcel');
  assert.deepEqual(await startOrder(dispatcher, jobs, 2), ['o/a#11', 'o/a#1']);
});

test('a priority label by the agent user is ignored', async () => {
  const tickets = Array.from({ length: 11 }, (_, i) => ['o/a', i + 1]);
  const { jobs, dispatcher } = await buildQueue(
    { ALLOWED_REPOS: 'o/a', HUMAN_LOGIN: 'marcel', PRIORITY_LABELS: '{"bug":30}' },
    tickets,
  );
  seen(dispatcher, 11, [], 'opened', 'openhands');
  seen(dispatcher, 11, ['bug'], 'label_updated', 'openhands-agent');
  assert.equal(jobs.prioritySetters.get('o/a#11')?.bug, 'openhands-agent');
  assert.deepEqual(await startOrder(dispatcher, jobs, 2), ['o/a#1', 'o/a#2']);
});

test('sub-issues of an old epic start before a newer standalone ticket', async () => {
  const config = loadConfig(env({ MAX_CONCURRENT: '1', MAX_RUNS_PER_HOUR: '1000' }));
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const api = fakeApi();
  // The forge answers the read of the epic #5 and has no dependencies; nothing else is needed.
  const send = async (url, request) => {
    if (!String(url).startsWith('https://forge.example/')) return api(url, request);
    const path = new URL(url).pathname;
    if (path.endsWith('/issues/5'))
      return { ok: true, status: 200, json: async () => ({ number: 5, state: 'open', body: 'An old epic' }) };
    if (path.endsWith('/dependencies')) return { ok: true, status: 200, json: async () => [] };
    return api(url, request);
  };
  const dispatcher = createDispatcher(config, jobs, send, quiet, () => ctx.clock);
  const sub = (number) => {
    const e = event('ai:ready', number);
    e.issue.body = 'Part of #5\n\n## Goal';
    return e;
  };
  await dispatcher.enqueue(sub(20));
  await dispatcher.enqueue(sub(21));
  ctx.clock += 1000;
  // The standalone ticket has the lower number but was queued last. Its root is its own number (7), above the root of the sub-issues (5).
  await dispatcher.enqueue(event('ai:ready', 7));
  assert.deepEqual(await startOrder(dispatcher, jobs, 3), ['owner/hello#20', 'owner/hello#21', 'owner/hello#7']);
});

test('aging lets a low-priority ticket start eventually', async () => {
  const LABELS = { PRIORITY_LABELS: '{"prio:urgent":100,"prio:low":-20}', PRIORITY_AGING_HOURS: '24' };
  // Ticket 1 is prio:low. After an hour it has no step yet, so the fresh ticket 2 (0) goes first.
  const early = await queueAt(LABELS, [
    [1, T],
    [2, T + HOUR],
  ]);
  early.jobs.setLabels('o/a#1', ['prio:low']);
  early.jobs.setPrioritySetter('o/a#1', 'prio:low', 'marcel');
  ctx.clock = T + HOUR;
  assert.deepEqual(await startOrder(early.dispatcher, early.jobs, 2), ['o/a#2', 'o/a#1']);
  // After 72 hours it has three steps: -20 + 30 = 10, above the fresh ticket 3 (0), so it goes first.
  const late = await queueAt(
    LABELS,
    [
      [1, T],
      [3, T + 72 * HOUR],
    ],
    'late.json',
  );
  late.jobs.setLabels('o/a#1', ['prio:low']);
  late.jobs.setPrioritySetter('o/a#1', 'prio:low', 'marcel');
  ctx.clock = T + 72 * HOUR;
  assert.deepEqual(await startOrder(late.dispatcher, late.jobs, 2), ['o/a#1', 'o/a#3']);
});

test('a prioritized ticket never overtakes its open dependency', async () => {
  // Ticket 3 is queued and open. Ticket 9 is urgent and waits for 3; the forge keeps 3 open, so 9 never starts.
  const config = loadConfig(
    env({
      ALLOWED_REPOS: 'o/a',
      HUMAN_LOGIN: 'marcel',
      MAX_CONCURRENT: '1',
      MAX_RUNS_PER_HOUR: '1000',
      PRIORITY_LABELS: '{"prio:urgent":100}',
      PRIORITY_INHERIT: '1',
    }),
  );
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  jobs.add({
    key: 'o/a#3:ai:ready',
    label: 'ai:ready',
    event: event('ai:ready', 3, { repository: REPO }),
    status: 'queued',
    created: ctx.clock,
  });
  waiting(jobs, 9, [3], ctx.clock + 1, 'prio:urgent');
  const dispatcher = createDispatcher(config, jobs, forgeSays({ 9: [3] }), quiet, () => ctx.clock);
  for (let i = 0; i < 4; i++) {
    await dispatcher.tick();
    for (const job of jobs.list('running')) ctx.states[job.conversation_id] = 'finished';
    ctx.clock += 1000;
  }
  assert.deepEqual(jobs.list('running').length, 0);
  assert.equal(jobs.list(true).find((job) => job.event.issue.number === 9).status, 'waiting');
  assert.deepEqual(
    ctx.calls.filter((call) => call.method === 'POST').map((call) => call.body.tags.issue),
    ['3'],
  );
});

test('repository weights are unchanged with priorities on', async () => {
  // The REPO_WEIGHTS scenario of test/direct-queue.test.ts, with PRIORITY_LABELS set and one labelled ticket in o/c.
  const tickets = [];
  for (let n = 1; n <= 24; n++) for (const full of ['o/a', 'o/b', 'o/c']) tickets.push([full, n]);
  const { jobs, dispatcher } = await buildQueue(
    {
      ALLOWED_REPOS: 'o/a,o/b,o/c',
      HUMAN_LOGIN: 'marcel',
      PRIORITY_LABELS: '{"bug":30}',
      REPO_WEIGHTS: JSON.stringify({ 'o/a': 2, 'O/C': 5 }),
    },
    tickets,
  );
  jobs.setLabels('o/c#24', ['bug']);
  jobs.setPrioritySetter('o/c#24', 'bug', 'marcel');
  const order = await startOrder(dispatcher, jobs, 24);
  const share = (list, repo) => list.filter((entry) => entry.startsWith(repo + '#')).length;
  assert.deepEqual(
    [share(order.slice(0, 8), 'o/a'), share(order.slice(0, 8), 'o/b'), share(order.slice(0, 8), 'o/c')],
    [2, 1, 5],
    'the first eight',
  );
  assert.deepEqual([share(order, 'o/a'), share(order, 'o/b'), share(order, 'o/c')], [6, 3, 15], 'all 24 starts');
  assert.equal(
    order.find((entry) => entry.startsWith('o/c#')),
    'o/c#24',
    'the labelled ticket goes first within o/c',
  );
  for (const repo of ['o/a', 'o/b', 'o/c']) {
    const numbers = order
      .filter((entry) => entry.startsWith(repo + '#'))
      .map((entry) => Number(entry.split('#')[1]))
      .filter((n) => !(repo === 'o/c' && n === 24));
    assert.deepEqual(
      numbers,
      [...numbers].sort((a, b) => a - b),
    );
  }
});
