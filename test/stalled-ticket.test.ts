// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The ticket watchdog (TICKET_STALL_MINUTES, ReviewSweep.watchStalled): an open ticket whose last run ended without a delivery is started once more;
// after NEEDS_HUMAN_RUNS such runs in a row (default 3) it gets NEEDS_HUMAN_LABEL, and no more runs start. The parent-comment hand-back is in direct.test.ts.

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { stallLine } from '#src/agent/review-sweep.js';
import { loadConfig } from '#src/config.js';
import { gaugeSamples, metrics } from '#src/metrics.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { buildStatus } from '#src/server/status.js';
import { JobStore } from '#src/store/jobs.js';

const repo = 'owner/hello';
const API = '/api/v1/repos/owner/hello';
const MINUTE = 60000;
const WORKER = '44444444-4444-4444-8444-444444444444';
const ESCALATE = '66666666-6666-4666-8666-666666666666';
const quiet = { error() {} };
let dir;
let clock;
let runs = 0;

const ROUTES = JSON.stringify({
  'ai:ready': { profile: WORKER, tier: 'free' },
  'ai:escalate': { profile: ESCALATE, tier: 'strong' },
  'ai:plan': { profile: WORKER, tier: 'free' },
  'ci:success': { profile: WORKER, tier: 'strong', on: 'ci_success' },
});

const env = (extra = {}) => ({
  FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
  OPENHANDS_API_URL: 'http://openhands:8000/',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  ALLOWED_REPOS: repo,
  HUMAN_LOGIN: 'marcel',
  LABEL_ROUTES: ROUTES,
  ERROR_RETRIES: '0',
  TICKET_PREFLIGHT: '0',
  AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL',
  FORGE_TOKEN: 'tok-secret-value',
  FORGE_URL: 'https://forge.example',
  DATA_FILE: join(dir, 'stalled.json'),
  ...extra,
});

// A fake Forgejo: the ticket (its state and labels come from `ticket`), the open pull requests, and the comments it receives.
function build(extra = {}, ticket = {}) {
  const config = loadConfig(env(extra));
  const jobs = new JobStore(join(dir, 'stalled-' + runs++ + '.json'));
  const forge = { calls: [] };
  const send = async (url, request) => {
    const u = new URL(url);
    if (u.host !== 'forge.example') {
      if (request.method === 'POST')
        return {
          ok: true,
          status: 201,
          json: async () => ({ id: 'conv-' + forge.calls.length, conversation_id: 'conv-' + forge.calls.length }),
        };
      return { ok: true, status: 200, json: async () => ({ execution_status: 'running', metrics: null, events: [] }) };
    }
    const path = u.pathname;
    const body = request.body ? JSON.parse(request.body) : undefined;
    forge.calls.push({ method: request.method, path, body });
    if (request.method === 'GET' && path === API + '/issues/26') {
      const value = {
        number: 26,
        title: 'T',
        html_url: 'https://forge.example/owner/hello/issues/26',
        state: ticket.state ?? 'open',
        labels: (ticket.labels ?? []).map((name) => ({ name })),
      };
      return { ok: true, status: 200, json: async () => value };
    }
    if (request.method === 'GET' && path === API + '/pulls')
      return { ok: true, status: 200, json: async () => ticket.pulls ?? [] };
    if (request.method === 'GET' && path === API + '/issues/26/dependencies')
      return { ok: true, status: 200, json: async () => [] };
    if (request.method === 'GET' && path === API + '/issues/26/blocks')
      return { ok: true, status: 200, json: async () => [] };
    if (request.method === 'GET' && path === API + '/labels') return { ok: true, status: 200, json: async () => [] };
    if (request.method === 'POST' && path.endsWith('/comments'))
      return { ok: true, status: 201, json: async () => ({}) };
    if (request.method === 'POST' && path === API + '/labels')
      return { ok: true, status: 201, json: async () => ({ id: body.name, name: body.name }) };
    if (request.method === 'POST' && path === API + '/issues/26/labels') {
      ticket.labels = [...new Set([...(ticket.labels ?? []), ...body.labels])];
      return { ok: true, status: 200, json: async () => [] };
    }
    if (request.method === 'PUT' || request.method === 'POST')
      return { ok: true, status: 201, json: async () => ({ id: 1, name: 'x' }) };
    return { ok: false, status: 404 };
  };
  const dispatcher = createDispatcher(config, jobs, send, quiet, () => clock);
  return {
    config,
    jobs,
    dispatcher,
    forge,
    comments: () =>
      forge.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/comments')).map((c) => c.body.body),
  };
}

// A finished (or failed, or running) run of ticket 26 on `label`, which ended `minutesAgo` minutes ago.
function seed(jobs, { label = 'ai:ready', status = 'done', minutesAgo = 200, number = 26 } = {}) {
  const ended = clock - minutesAgo * MINUTE;
  const job = jobs.add({
    key: repo + '#' + number + ':' + label,
    label,
    status,
    created: ended - MINUTE,
    event: {
      type: 'issues.labeled',
      label,
      repository: { full_name: repo, clone_url: null, default_branch: 'main' },
      issue: {
        number,
        title: 'T',
        body: 'B',
        html_url: 'https://forge.example/owner/hello/issues/' + number,
        comments: 0,
        labels: [label],
      },
      sender: { login: 'marcel' },
    },
  });
  Object.assign(job, { started: ended - MINUTE, finished: status === 'running' ? undefined : ended });
  return job;
}
const ticketJobs = (jobs) => jobs.list().filter((job) => job.key.startsWith(repo + '#26:'));
const stalled = (jobs) => jobs.stalled.get(repo + '#26');

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-stalled-'));
  clock = 3_000_000_000;
});
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

test('TICKET_STALL_MINUTES defaults to 180, and 0 switches the ticket watchdog off', () => {
  assert.equal(loadConfig(env()).ticketStallMinutes, 180);
  assert.throws(
    () => loadConfig(env({ TICKET_STALL_MINUTES: '-1' })),
    /TICKET_STALL_MINUTES must be an integer between 0 and 10080/,
  );
  const t = build({ TICKET_STALL_MINUTES: '0' });
  seed(t.jobs);
  return t.dispatcher.sweep.watchStalled(repo, [], clock).then((acted) => {
    assert.equal(acted, 0);
    assert.equal(ticketJobs(t.jobs).length, 1, 'no run started');
    assert.equal(t.jobs.stalled.size, 0);
  });
});

test('a ticket stalled for TICKET_STALL_MINUTES is started once more on its own route, told that nothing was delivered', async () => {
  const t = build();
  seed(t.jobs);
  assert.equal(await t.dispatcher.sweep.watchStalled(repo, [], clock), 1);
  const again = ticketJobs(t.jobs);
  assert.equal(again.length, 2);
  const restart = again.at(-1);
  assert.equal(restart.label, 'ai:ready');
  assert.equal(restart.event.stall_retry, true);
  assert.notEqual(restart.status, 'done');
  assert.deepEqual({ restarts: stalled(t.jobs).restarts, human: stalled(t.jobs).human }, { restarts: 1, human: false });
  assert.match(
    stallLine(restart.event),
    /ended without a pull request, without a comment and with the ticket still open/,
  );
  assert.equal(stallLine({ stall_retry: false, issue: { number: 26 } }), '');
  assert.equal(await t.dispatcher.sweep.watchStalled(repo, [], clock), 0, 'the new run is active: nothing more');
  assert.equal(ticketJobs(t.jobs).length, 2);
});

test('with escalate_to on the route, the one restart runs on the escalation route', async () => {
  const t = build({
    LABEL_ROUTES: JSON.stringify({
      ...JSON.parse(ROUTES),
      'ai:ready': { profile: WORKER, tier: 'free', escalate_to: 'ai:escalate' },
    }),
  });
  seed(t.jobs);
  await t.dispatcher.sweep.watchStalled(repo, [], clock);
  assert.equal(ticketJobs(t.jobs).at(-1).label, 'ai:escalate');
});

// A run ended `minutesAgo` minutes ago (its start ten minutes before that); `extra` is merged in, e.g. a delivery or an error.
function finish(job, minutesAgo, extra = {}) {
  return Object.assign(job, {
    status: 'done',
    started: clock - (minutesAgo + 10) * MINUTE,
    finished: clock - minutesAgo * MINUTE,
    ...extra,
  });
}

// Three runs in a row end without a delivery: the first two are started once more, the third sets NEEDS_HUMAN_LABEL.
async function toNeedsHuman(t, { error = 'OpenHands run failed: quota exceeded' } = {}) {
  seed(t.jobs, { minutesAgo: 400 });
  await t.dispatcher.sweep.watchStalled(repo, [], clock);
  finish(ticketJobs(t.jobs).at(-1), 300);
  await t.dispatcher.sweep.watchStalled(repo, [], clock);
  assert.equal(stalled(t.jobs).restarts, 2, 'the second stall starts the ticket once more');
  finish(ticketJobs(t.jobs).at(-1), 200, { error });
  return t.dispatcher.sweep.watchStalled(repo, [], clock);
}

test('three runs in a row without a delivery set ai:needs-human once, with one comment, and start no more runs', async () => {
  const ticket = { labels: [] };
  const t = build({}, ticket);
  assert.equal(await toNeedsHuman(t), 1);
  assert.equal(stalled(t.jobs).human, true);
  assert.equal(stalled(t.jobs).count, 3);
  assert.deepEqual(ticket.labels, ['ai:needs-human'], 'the watchdog never sets ai:blocked');
  assert.equal(ticketJobs(t.jobs).length, 3, 'no run starts after the third');
  assert.match(t.comments().at(-1), /^@marcel ForgeHands: issue #26 needs a human: its last 3 runs in a row ended/);
  assert.match(t.comments().at(-1), /> OpenHands run failed: quota exceeded/, 'the error is quoted as data');
  assert.equal(t.comments().length, 1, 'one comment');
  assert.equal(await t.dispatcher.sweep.watchStalled(repo, [], clock), 0, 'the label is on: nothing more');
  assert.equal(ticketJobs(t.jobs).length, 3);
  const status = buildStatus({ config: t.config, jobs: t.jobs, now: clock });
  assert.deepEqual(
    status.needs_human.map((entry) => [entry.number, entry.count, entry.last_error]),
    [[26, 3, 'OpenHands run failed: quota exceeded']],
  );
  assert.equal(
    status.waiting_for_human.filter((entry) => entry.issue === 26).map((entry) => entry.reason)[0],
    'stalled_ticket',
  );
  assert.equal(metrics.render().includes('forgehands_stalled_ticket_actions_total{action="human"}'), true);
  assert.equal(
    gaugeSamples(t.config, t.jobs, new Map(), clock).find((entry) => entry.name === 'forgehands_stalled_tickets').value,
    1,
  );
});

test('a run that delivered a comment resets the count: two empty runs after it start the ticket again, no label', async () => {
  const ticket = { labels: [] };
  const t = build({}, ticket);
  finish(seed(t.jobs, { minutesAgo: 500 }), 500, { delivered_on: 26 });
  seed(t.jobs, { minutesAgo: 300 });
  seed(t.jobs, { minutesAgo: 200 });
  assert.equal(await t.dispatcher.sweep.watchStalled(repo, [], clock), 1);
  assert.equal(ticketJobs(t.jobs).length, 4);
  assert.equal(stalled(t.jobs).human, false);
  assert.deepEqual(ticket.labels, []);
});

test('an open agent pull request seen after a run counts as its delivery, so the count starts again', async () => {
  const open = {
    number: 5,
    head: { ref: 'ai/issue-26' },
    state: 'open',
    merged: false,
    updated_at: new Date(clock).toISOString(),
  };
  const ticket = { labels: [] };
  const t = build({}, ticket);
  const first = seed(t.jobs, { minutesAgo: 400 });
  assert.equal(await t.dispatcher.sweep.watchStalled(repo, [open], clock), 0);
  assert.equal(first.delivered_pr, 26);
  seed(t.jobs, { minutesAgo: 300 });
  seed(t.jobs, { minutesAgo: 200 });
  assert.equal(await t.dispatcher.sweep.watchStalled(repo, [], clock), 1, 'two empty runs: started once more');
  assert.deepEqual(ticket.labels, [], 'no label after two empty runs');
});

test('ai:needs-human stays on until the human takes it off; then the count starts again and the ticket is started once more', async () => {
  const ticket = { labels: [] };
  const t = build({}, ticket);
  await toNeedsHuman(t);
  // The restarted run may still be starting in the background; once it has ended, the ticket is looked at again.
  await new Promise((resolve) => setTimeout(resolve, 20));
  for (const job of ticketJobs(t.jobs)) if (job.status === 'running') finish(job, 200);
  ticket.labels = [];
  assert.equal(await t.dispatcher.sweep.watchStalled(repo, [], clock), 1);
  assert.equal(stalled(t.jobs).human, false);
  assert.equal(stalled(t.jobs).restarts, 1);
  assert.equal(ticketJobs(t.jobs).length, 4, 'one run starts after the label came off');
});

test('NEEDS_HUMAN_RUNS=0 starts the ticket once more and then leaves it: no label, no further runs', async () => {
  const ticket = { labels: [] };
  const t = build({ NEEDS_HUMAN_RUNS: '0' }, ticket);
  seed(t.jobs, { minutesAgo: 400 });
  await t.dispatcher.sweep.watchStalled(repo, [], clock);
  finish(ticketJobs(t.jobs).at(-1), 300);
  assert.equal(await t.dispatcher.sweep.watchStalled(repo, [], clock), 0);
  assert.equal(ticketJobs(t.jobs).length, 2);
  assert.deepEqual(ticket.labels, []);
  assert.equal(stalled(t.jobs).human, false);
});

test('NEEDS_HUMAN_RUNS and NEEDS_HUMAN_LABEL have their defaults and the runs limit is checked', () => {
  const config = loadConfig(env());
  assert.equal(config.needsHumanRuns, 3);
  assert.equal(config.needsHumanLabel, 'ai:needs-human');
  assert.throws(
    () => loadConfig(env({ NEEDS_HUMAN_RUNS: '21' })),
    /NEEDS_HUMAN_RUNS must be an integer between 0 and 20/,
  );
});

test('a blocked label set by hand is left alone: the watchdog neither replaces nor removes it', async () => {
  const ticket = { labels: ['ai:blocked'] };
  const t = build({}, ticket);
  seed(t.jobs, { minutesAgo: 400 });
  assert.equal(await t.dispatcher.sweep.watchStalled(repo, [], clock), 0);
  assert.deepEqual(ticket.labels, ['ai:blocked']);
  assert.equal(t.jobs.stalled.size, 0);
});

test('a ticket with an open agent pull request, a running, queued or waiting run, or a blocked or hold label is left alone', async () => {
  const open = {
    number: 5,
    head: { ref: 'ai/issue-26' },
    state: 'open',
    merged: false,
    updated_at: new Date(clock).toISOString(),
  };
  const cases = {
    'an open agent pull request': { jobs: {}, ticket: { pulls: [open] } },
    'a running run': { jobs: { status: 'running', minutesAgo: 200 } },
    'a queued run': { jobs: { status: 'queued', minutesAgo: 200 } },
    'a waiting run': { jobs: { status: 'waiting', minutesAgo: 200 } },
    'the blocked label': { jobs: {}, ticket: { labels: ['ai:blocked'] } },
    'the hold label': { jobs: {}, ticket: { labels: ['ai:hold'] } },
    'the needs-human label': { jobs: {}, ticket: { labels: ['ai:needs-human'] } },
  };
  for (const name of Object.keys(cases)) {
    const t = build({}, cases[name].ticket ?? {});
    seed(t.jobs, cases[name].jobs.status ? { status: cases[name].jobs.status, minutesAgo: 200 } : {});
    assert.equal(await t.dispatcher.sweep.watchStalled(repo, cases[name].ticket?.pulls ?? [], clock), 0, name);
    assert.equal(ticketJobs(t.jobs).length, 1, name);
    assert.equal(t.jobs.stalled.size, 0, name);
  }
});

test('a run that ended less than TICKET_STALL_MINUTES ago, an epic, or a closed ticket is left alone', async () => {
  const recent = build();
  seed(recent.jobs, { minutesAgo: 60 });
  assert.equal(await recent.dispatcher.sweep.watchStalled(repo, [], clock), 0);
  const epic = build();
  seed(epic.jobs, { label: 'ai:plan' });
  assert.equal(await epic.dispatcher.sweep.watchStalled(repo, [], clock), 0);
  assert.equal(ticketJobs(epic.jobs).length, 1);
  const closed = build({}, { state: 'closed' });
  seed(closed.jobs);
  assert.equal(await closed.dispatcher.sweep.watchStalled(repo, [], clock), 0);
  assert.equal(ticketJobs(closed.jobs).length, 1);
});

test('DRY_RUN: the review sweep starts nothing and calls nobody', async () => {
  const t = build({ DRY_RUN: '1' });
  seed(t.jobs);
  await t.dispatcher.sweep.run();
  assert.equal(ticketJobs(t.jobs).length, 1);
  assert.equal(t.forge.calls.filter((c) => c.method !== 'GET').length, 0);
});
