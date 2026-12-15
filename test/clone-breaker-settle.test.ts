// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The half-open trial is settled by the terminal outcome of its own run: only a fresh pull request of the agent proves a checkout and closes the
// breaker; a comment, an old pull request, the pull request of another ticket, a failed run or a failed read reopen it in the same incident.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { CLONE_BREAKER_HOLD_MS, CLONE_BREAKER_TRIAL_MS } from '#src/agent/clone-breaker.js';
import { loadConfig } from '#src/config.js';
import { Notifier } from '#src/notify/index.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import { API, ctx, env, event, fakeApi, fakeForgejo, quiet, starts } from './helpers/direct.ts';

const iso = (at) => new Date(at).toISOString();
const pull = (issue, at, extra = {}) => ({
  number: 100 + issue,
  state: 'open',
  merged: false,
  updated_at: iso(at),
  user: { login: 'openhands' },
  head: { ref: 'ai/issue-' + issue, sha: 'cafe' + issue, repo: { full_name: 'owner/hello' } },
  ...extra,
});

// The real dispatcher, scheduler and ledger on the controlled clock of the helpers; only the two HTTP services are fakes. Tickets 26 and 27
// are routed on the fake forge, the pull requests and comments it answers are read from `world`.
async function setup(extra = {}) {
  const world = { pulls: [], comments: {}, sent: [], userFails: false };
  const config = loadConfig(
    env({ HUMAN_LOGIN: 'marcel', RESUME_ATTEMPTS: '0', MAX_CONCURRENT: '3', MAX_CONCURRENT_PER_TIER: '3', ...extra }),
  );
  const jobs = new JobStore(join(ctx.dir, 'settle-' + ctx.deliveryRuns++ + '.json'));
  await jobs.load();
  const routes = {
    'GET /api/v1/user': () => (world.userFails ? { __status: 503 } : { login: 'openhands' }),
    ['GET ' + API + '/pulls']: () => world.pulls,
  };
  for (const number of [26, 27, 28]) {
    routes['GET ' + API + '/issues/' + number + '/comments'] = () => world.comments[number] ?? [];
    routes['POST ' + API + '/issues/' + number + '/comments'] = {};
  }
  const forgejo = fakeForgejo(routes);
  const api = fakeApi();
  const send = (url, request) =>
    String(url).startsWith('https://forge.example/') ? forgejo.send(url, request) : api(url, request);
  const notifier = new Notifier(
    [
      {
        name: 'test',
        send: async (message) => {
          world.sent.push(message);
        },
      },
    ],
    ['handover'],
    () => false,
    quiet,
    () => {},
  );
  const dispatcher = createDispatcher(config, jobs, send, quiet, () => ctx.clock, notifier);
  const record = () => jobs.meta.clone_breaker;
  const running = (number) => jobs.list('running').find((job) => job.event.issue.number === number);
  const end = async (job, state = 'finished') => {
    ctx.states[job.conversation_id] = state;
    await dispatcher.tick();
  };
  return { world, jobs, dispatcher, forgejo, record, running, end };
}

// Three reports from three conversations of two repositories open the breaker (CLONE_BREAKER_MIN_*).
async function open(t) {
  await t.dispatcher.reportCloneFailure(
    { class: 'clone_failed', repository: 'owner/a', conversation: 'trip-1' },
    'owner/a',
  );
  await t.dispatcher.reportCloneFailure(
    { class: 'clone_failed', repository: 'owner/a', conversation: 'trip-2' },
    'owner/a',
  );
  await t.dispatcher.reportCloneFailure(
    { class: 'repository_not_found', repository: 'owner/b', conversation: 'trip-3' },
    'owner/b',
  );
  assert.equal(t.dispatcher.cloneBreaker.state(), 'open');
}

// The breaker is open, the hold has passed and one trial run for ticket 26 is going.
async function withTrial(extra) {
  const t = await setup(extra);
  await open(t);
  await t.dispatcher.enqueue(event('ai:ready', 26));
  ctx.clock += CLONE_BREAKER_HOLD_MS + 1;
  await t.dispatcher.tick();
  const trial = t.running(26);
  assert.ok(trial, 'the trial started');
  assert.equal(t.record().trial.conversation, trial.conversation_id);
  assert.equal(t.world.sent.length, 1, 'one hand-over for the incident');
  return { ...t, trial, incident: t.record().incident, started: trial.started };
}

test('(a) a trial run that ends with a fresh pull request of the agent closes the breaker and clears the window', async () => {
  const t = await withTrial();
  ctx.clock += 3 * 60000;
  t.world.pulls = [pull(26, ctx.clock)];
  await t.end(t.trial);
  assert.equal(t.dispatcher.cloneBreaker.state(), 'closed');
  assert.deepEqual(t.record().failures, []);
  assert.equal(t.record().trial, null);
  assert.equal(t.world.sent.length, 1);
});

test('(b) a trial run that ends with only a comment reopens the breaker in the same incident without a second notification', async () => {
  const t = await withTrial();
  ctx.clock += 3 * 60000;
  t.world.comments[26] = [
    { user: { login: 'openhands' }, created_at: iso(ctx.clock), body: 'Implemented as the ticket asks.' },
  ];
  await t.end(t.trial);
  assert.equal(t.dispatcher.cloneBreaker.state(), 'open');
  assert.equal(t.record().incident, t.incident);
  assert.equal(t.record().trial, null);
  assert.equal(t.record().retry_at, ctx.clock + CLONE_BREAKER_HOLD_MS);
  assert.equal(t.world.sent.length, 1, 'no second notification');
});

test('(c) an old pull request, one of another ticket, one of another author or a failed read leaves the breaker open', async () => {
  const cases = {
    'a pull request older than the run': (t) => {
      t.world.pulls = [pull(26, t.started - 1)];
    },
    'the pull request of another ticket': (t) => {
      t.world.pulls = [pull(27, t.started + 1000)];
    },
    'a pull request of somebody else': (t) => {
      t.world.pulls = [pull(26, t.started + 1000, { user: { login: 'marcel' } })];
    },
    'a pull request from a fork': (t) => {
      t.world.pulls = [pull(26, t.started + 1000, { head: { ref: 'ai/issue-26', repo: { full_name: 'fork/hello' } } })];
    },
    'an unreadable agent login': (t) => {
      t.world.userFails = true;
      t.world.pulls = [pull(26, t.started + 1000)];
    },
  };
  for (const [name, arrange] of Object.entries(cases)) {
    ctx.states = {};
    const t = await withTrial();
    ctx.clock += 3 * 60000;
    arrange(t);
    await t.end(t.trial);
    assert.equal(t.dispatcher.cloneBreaker.state(), 'open', name);
    assert.equal(t.record().incident, t.incident, name);
    assert.equal(t.world.sent.length, 1, name);
  }
});

test('(c) a pull request that is no longer than the run start by one millisecond counts as the checkout', async () => {
  const t = await withTrial();
  ctx.clock += 3 * 60000;
  t.world.pulls = [pull(26, t.started)];
  await t.end(t.trial);
  assert.equal(t.dispatcher.cloneBreaker.state(), 'closed');
});

test('(d) a trial run that failed reopens the breaker even with a fresh pull request', async () => {
  for (const state of ['stuck', 'error']) {
    ctx.states = {};
    const t = await withTrial();
    ctx.clock += 3 * 60000;
    t.world.pulls = [pull(26, ctx.clock)];
    await t.end(t.trial, state);
    assert.equal(t.dispatcher.cloneBreaker.state(), 'open', state);
    assert.equal(t.record().incident, t.incident, state);
    assert.equal(t.record().trial, null, state);
    assert.equal(t.world.sent.length, 1, state);
  }
});

test('(e) a non-trial job that ends with a pull request does not close the breaker', async () => {
  const t = await setup();
  await t.dispatcher.enqueue(event('ai:ready', 27));
  await t.dispatcher.tick();
  const other = t.running(27);
  assert.ok(other, 'a run that began before the breaker opened');
  await open(t);
  await t.dispatcher.enqueue(event('ai:ready', 26));
  ctx.clock += CLONE_BREAKER_HOLD_MS + 1;
  await t.dispatcher.tick();
  const trial = t.running(26);
  assert.ok(trial);
  t.forgejo.calls.length = 0;
  t.world.pulls = [pull(27, ctx.clock)];
  await t.end(other);
  assert.equal(other.status, 'done');
  assert.equal(t.dispatcher.cloneBreaker.state(), 'half_open');
  assert.equal(t.record().trial.conversation, trial.conversation_id, 'the trial is still its own');
  assert.equal(
    t.forgejo.calls.some((call) => call.path === '/api/v1/user'),
    false,
    'a job that is no trial costs no identity read',
  );
});

test('(f) after a reopen and a new hold exactly one new trial is admitted', async () => {
  const t = await withTrial();
  await t.dispatcher.enqueue(event('ai:ready', 27));
  await t.dispatcher.enqueue(event('ai:ready', 28));
  ctx.clock += 3 * 60000;
  await t.end(t.trial);
  assert.equal(t.dispatcher.cloneBreaker.state(), 'open');
  const before = starts().length;
  await t.dispatcher.tick();
  assert.equal(starts().length, before, 'the hold starts nothing');
  ctx.clock += CLONE_BREAKER_HOLD_MS + 1;
  await t.dispatcher.tick();
  await t.dispatcher.tick();
  assert.equal(starts().length, before + 1, 'one trial, not two');
  assert.equal(t.dispatcher.cloneBreaker.state(), 'half_open');
  assert.equal(
    t.jobs.list('queued').length,
    2,
    'the other two wait, the ended ticket is queued again for its own retry',
  );
  assert.equal(t.world.sent.length, 1);
});

test('(g) the clock past the trial deadline without an end does not close the breaker', async () => {
  const t = await withTrial();
  ctx.clock += CLONE_BREAKER_TRIAL_MS + 1;
  t.world.pulls = [pull(26, ctx.clock)];
  await t.dispatcher.tick();
  assert.equal(t.trial.status, 'running');
  assert.notEqual(t.dispatcher.cloneBreaker.state(), 'closed');
  assert.equal(t.dispatcher.cloneBreaker.state(), 'open');
  assert.equal(t.record().incident, t.incident);
});

test('a trial run whose clone handback was confirmed is not settled a second time', async () => {
  const t = await withTrial();
  ctx.clock += 3 * 60000;
  t.world.comments[26] = [
    {
      user: { login: 'openhands' },
      created_at: iso(ctx.clock),
      body: 'git clone https://forge.example/owner/hello.git failed: fatal: transport error',
    },
  ];
  const settled = [];
  const settle = t.dispatcher.cloneBreaker.settleTrial.bind(t.dispatcher.cloneBreaker);
  t.dispatcher.cloneBreaker.settleTrial = (...args) => {
    settled.push(args[1]);
    return settle(...args);
  };
  await t.end(t.trial);
  assert.equal(t.dispatcher.cloneBreaker.state(), 'open');
  assert.equal(t.record().incident, t.incident);
  assert.equal(t.record().retry_at, ctx.clock + CLONE_BREAKER_HOLD_MS, 'one hold from the handback');
  assert.equal(t.jobs.list().find((job) => job.event.issue.number === 26).infra_retry, 1);
  assert.deepEqual(
    settled.filter((outcome) => outcome === 'inconclusive'),
    [],
    'no second settle as inconclusive',
  );
  assert.equal(t.world.sent.length, 1);
});
