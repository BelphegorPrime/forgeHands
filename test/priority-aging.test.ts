// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// Priority aging (PRIORITY_AGING_HOURS): a waiting ticket gains priority over time, so a low label does not starve it (#247).

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import { ctx, env, event, fakeApi, quiet, startOrder } from './helpers/direct.ts';

const HOUR = 3600000;
const T = 1_000_000;

// Queued tickets of one repository with their own `created` times, one start at a time.
async function queue(extra: Record<string, string>, tickets: Array<[number, number]>, file = 'jobs.json') {
  const config = loadConfig(
    env({ ALLOWED_REPOS: 'o/a', HUMAN_LOGIN: 'marcel', MAX_CONCURRENT: '1', MAX_RUNS_PER_HOUR: '1000', ...extra }),
  );
  const jobs = new JobStore(join(ctx.dir, file));
  await jobs.load();
  for (const [number, created] of tickets) {
    const e = event('ai:ready', number, {
      repository: { full_name: 'o/a', clone_url: 'https://forge.example/o/a.git', default_branch: 'main' },
    });
    jobs.add({ key: 'o/a#' + number + ':ai:ready', label: 'ai:ready', event: e, status: 'queued', created });
  }
  return { jobs, dispatcher: createDispatcher(config, jobs, fakeApi(), quiet, () => ctx.clock) };
}
// A label on a ticket, set by `setter` (HUMAN_LOGIN by default), as the dispatcher records it.
const labelled = (jobs, number, labels, setter = 'marcel') => {
  jobs.setLabels('o/a#' + number, labels);
  for (const label of labels) jobs.setPrioritySetter('o/a#' + number, label, setter);
};
const LABELS = { PRIORITY_LABELS: '{"prio:urgent":100,"prio:low":-20}', PRIORITY_AGING_HOURS: '24' };

test('aging lets a low-priority ticket start eventually', async () => {
  // Ticket 1 is labelled prio:low and waited 72 hours: 3 steps of 10 points, -20 + 30 = 10, which is above a fresh ticket (0).
  const old = await queue(LABELS, [
    [1, T],
    [2, T + 72 * HOUR],
  ]);
  labelled(old.jobs, 1, ['prio:low']);
  ctx.clock = T + 72 * HOUR;
  assert.deepEqual(await startOrder(old.dispatcher, old.jobs, 2), ['o/a#1', 'o/a#2']);

  // Only an hour has passed: no step yet, so the fresh ticket (0) goes before prio:low (-20).
  const fresh = await queue(
    LABELS,
    [
      [1, T],
      [2, T + HOUR],
    ],
    'fresh.json',
  );
  labelled(fresh.jobs, 1, ['prio:low']);
  ctx.clock = T + HOUR;
  assert.deepEqual(await startOrder(fresh.dispatcher, fresh.jobs, 2), ['o/a#2', 'o/a#1']);
});

test('aging never lifts a job to the highest priority', async () => {
  // Ticket 2 has no label and waited 1000 hours: its priority is capped at 99, one below prio:urgent (100) on a fresh ticket 1.
  const { jobs, dispatcher } = await queue(LABELS, [
    [2, T],
    [1, T + 1000 * HOUR],
  ]);
  labelled(jobs, 1, ['prio:urgent']);
  ctx.clock = T + 1000 * HOUR;
  assert.deepEqual(await startOrder(dispatcher, jobs, 2), ['o/a#1', 'o/a#2']);
});

test('aging does nothing without PRIORITY_LABELS', async () => {
  // No priorities at all: the older ticket 9 waited 72 hours, yet the lower number ticket 3 starts first, as before.
  const { jobs, dispatcher } = await queue({ PRIORITY_AGING_HOURS: '24' }, [
    [9, T],
    [3, T + 72 * HOUR],
  ]);
  ctx.clock = T + 72 * HOUR;
  assert.deepEqual(await startOrder(dispatcher, jobs, 2), ['o/a#3', 'o/a#9']);
});

test('a custom PRIORITY_AGING_HOURS changes the pace', async () => {
  // With one hour per step, prio:low (-20) waited 5 hours: -20 + 50 = 30, above a fresh ticket (0). With the default 24 hours it would not start first.
  const { jobs, dispatcher } = await queue({ ...LABELS, PRIORITY_AGING_HOURS: '1' }, [
    [1, T],
    [2, T + 5 * HOUR],
  ]);
  labelled(jobs, 1, ['prio:low']);
  ctx.clock = T + 5 * HOUR;
  assert.deepEqual(await startOrder(dispatcher, jobs, 2), ['o/a#1', 'o/a#2']);
});
