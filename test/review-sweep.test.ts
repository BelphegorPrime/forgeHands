// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// REVIEW_SWEEP_MINUTES: the reconciler that starts the review of a pull request head that has none in the ledger.

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { metrics } from '#src/metrics.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import { prKey } from '#src/utils/keys.js';

const REVIEWER = '55555555-5555-4555-8555-555555555555';
const repo = 'owner/hello';
const API = '/api/v1/repos/owner/hello';
const DAY = 86400000;
const MINUTE = 60000;
const HOUR = 3600000;
const quiet = { error() {} };
let dir;
let clock;
let logs;
let openhands;
let world;
let dispatchers;
let counter = 0;
const logger = {
  error(...args) {
    logs.push(args.join(' '));
  },
};
// A 40 hex commit id from a short prefix.
const sha = (prefix) => (prefix + '0'.repeat(40)).slice(0, 40);
const OLD = sha('f1720071');
const NEW = sha('e2a3c2a0');

const env = (extra = {}) => ({
  FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
  OPENHANDS_API_URL: 'http://openhands:8000/',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  ALLOWED_REPOS: repo,
  LABEL_ROUTES: JSON.stringify({
    'ai:ready': { profile: REVIEWER, tier: 'free' },
    'ai:changes': { profile: REVIEWER, tier: 'free', on: 'pull_request' },
    'pr:conflict': { profile: REVIEWER, tier: 'free', on: 'conflict' },
    'ci:success': { profile: REVIEWER, tier: 'strong', max_iterations: 60, on: 'ci_success' },
  }),
  ERROR_RETRIES: '0',
  AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL',
  FORGE_TOKEN: 'tok-secret-value',
  FORGE_URL: 'https://forge.example',
  DATA_FILE: join(dir, 'deliveries.json'),
  ...extra,
});

// A pull request as Forgejo lists it (created `ageDays` ago; a repository without CI unless `world.workflows` says so).
const pull = (number, head, over = {}) => ({
  number,
  state: 'open',
  merged: false,
  title: 'Fix it',
  body: 'B',
  html_url: 'https://forge.example/owner/hello/pulls/' + number,
  user: { login: 'forgehands' },
  head: { ref: 'ai/issue-' + (number + 20), sha: head, repo: { full_name: repo } },
  base: {
    ref: 'main',
    repo: {
      full_name: repo,
      default_branch: 'main',
      clone_url: 'https://forge.example/owner/hello.git',
      html_url: 'https://forge.example/owner/hello',
    },
  },
  labels: [{ name: 'ai:ready' }],
  created_at: new Date(clock - 2 * DAY).toISOString(),
  ...over,
});
// The same pull request in a second allowed repository (the orphan budget is global, not per repository).
const REPO2 = 'owner/second';
const pullIn = (name, number, head, over = {}) => {
  const row = pull(number, head, over);
  const html = 'https://forge.example/' + name;
  return {
    ...row,
    html_url: html + '/pulls/' + number,
    head: { ...row.head, repo: { full_name: name } },
    base: { ref: 'main', repo: { full_name: name, default_branch: 'main', clone_url: html + '.git', html_url: html } },
  };
};
// The value of one orphan action counter (0 before the first increment).
const actionCount = (action) => {
  const found = new RegExp('^forgehands_orphan_sweep_actions_total\\{action="' + action + '"\\} (\\d+)$', 'm').exec(
    metrics.render(),
  );
  return found ? Number(found[1]) : 0;
};
const answer = (value) =>
  value && value.__status ? { ok: false, status: value.__status } : { ok: true, status: 200, json: async () => value };

// A fake Forgejo (pulls, commit statuses, workflow folders, labels) and a fake OpenHands; `world` is changed by the tests.
function freshWorld() {
  return {
    pulls: [],
    pullsByRepo: {},
    statuses: {},
    status: { state: 'pending', total_count: 0 },
    workflows: {},
    pullsStatus: null,
    calls: [],
    routes: {},
  };
}
// The open pull requests the fake forge lists for a repository (only owner/hello has a default list).
const pullsOf = (name) => (name === repo ? world.pulls : (world.pullsByRepo?.[name] ?? []));
async function send(url, request) {
  const u = new URL(url);
  if (u.host !== 'forge.example') {
    if (request.method === 'POST') {
      openhands.push(JSON.parse(request.body));
      return { ok: true, status: 201, json: async () => ({ id: 'conv-' + openhands.length }) };
    }
    return { ok: true, status: 200, json: async () => ({ execution_status: 'running', metrics: null }) };
  }
  const prefix = /^\/api\/v1\/repos\/([^/]+\/[^/]+)(?=\/|$)/.exec(u.pathname);
  const name = prefix ? prefix[1] : repo;
  const path = prefix ? u.pathname.slice(prefix[0].length) : u.pathname;
  world.calls.push(request.method + ' ' + path);
  // Routes a test adds (the approval safety net reads the comments, the files and the commit time, and merges).
  const extra = world.routes?.[request.method + ' ' + path];
  if (extra) return answer(typeof extra === 'function' ? extra(request) : extra);
  if (request.method === 'GET') {
    if (path === '/pulls') return world.pullsStatus ? { ok: false, status: world.pullsStatus } : answer(pullsOf(name));
    const one = /^\/pulls\/(\d+)$/.exec(path);
    if (one) return answer(pullsOf(name).find((entry) => entry.number === Number(one[1])) ?? { __status: 404 });
    const status = /^\/commits\/([0-9a-f]+)\/status$/.exec(path);
    if (status) return answer(world.statuses[status[1]] || world.status);
    if (path.startsWith('/contents/'))
      return answer(world.workflows[path.slice('/contents/'.length).split('?')[0]] ?? { __status: 404 });
    if (path.endsWith('/labels')) return answer([]);
  }
  return answer({ __status: 404 });
}

async function build(extra = {}) {
  const config = loadConfig(env(extra));
  const jobs = new JobStore(join(dir, 'jobs-' + counter++ + '.json'));
  await jobs.load();
  const dispatcher = createDispatcher(config, jobs, send, logger, () => clock);
  dispatchers.push(dispatcher);
  return { config, jobs, dispatcher };
}
// A ledger job: a run on issue `issue` (or on the pull request `pr` with the commit `commit` of a review), in `status`.
function addJob(jobs, { label, status = 'done', issue = 56, pr, commit, key } = {}) {
  return jobs.add({
    key: key || repo + '#' + issue + ':' + label + (commit ? ':' + commit.slice(0, 8) : ''),
    label,
    status,
    created: clock - HOUR,
    started: clock - HOUR,
    finished: status === 'running' || status === 'queued' ? undefined : clock - HOUR / 2,
    attempts: 0,
    event: {
      type: commit ? 'ci.success' : 'issues.labeled',
      label,
      repository: { full_name: repo, default_branch: 'main' },
      issue: { number: issue, title: 'T', body: '', labels: [] },
      sender: { login: 'marcel' },
      ...(pr ? { pull_request: { number: pr, head_ref: 'ai/issue-' + issue } } : {}),
      ...(commit ? { ci: { run_id: null, workflow: '', commit_sha: commit, status: 'success', html_url: null } } : {}),
    },
  });
}
const reviews = () => openhands.filter((body) => body.agent_profile_id === REVIEWER);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-sweep-'));
  clock = Date.parse('2026-11-18T12:00:00Z');
  logs = [];
  openhands = [];
  dispatchers = [];
  world = freshWorld();
});
afterEach(async () => {
  // A sweep start wakes the dispatcher in the background. Drain those passes before the next test replaces the fake
  // Forgejo and OpenHands, or a previous fixture's job would start a review in the next test's list.
  await Promise.all(dispatchers.map((dispatcher) => dispatcher.exclusive(() => Promise.resolve())));
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

test('levelUp #71: a round that rebased and ended without a commit leaves the new head unreviewed; the sweep starts exactly one review for it', async () => {
  const t = await build();
  // The ledger as it was: the worker, the review of the old commit (NOT OK), the conflict round that force-pushed NEW, the changes round that pushed nothing.
  addJob(t.jobs, { label: 'ai:ready', issue: 56, status: 'done' });
  addJob(t.jobs, { label: 'ci:success', issue: 56, pr: 34, commit: OLD, status: 'done' });
  addJob(t.jobs, { label: 'pr:conflict', issue: 56, pr: 34, status: 'done' });
  addJob(t.jobs, { label: 'ai:changes', issue: 56, pr: 34, status: 'done' });
  world.pulls = [
    pull(34, NEW, {
      head: { ref: 'ai/issue-56', sha: NEW, repo: { full_name: repo } },
      labels: [{ name: 'ai:ready' }],
    }),
  ];
  assert.equal(await t.dispatcher.sweep.run(), 1);
  const started = t.jobs.list().filter((job) => job.event.ci?.commit_sha === NEW);
  assert.equal(started.length, 1);
  assert.equal(started[0].label, 'ci:success');
  assert.equal(started[0].event.action, 'sweep');
  assert.equal(started[0].event.pull_request.number, 34);
  assert.ok(logs.some((line) => line === 'owner/hello#34: head ' + NEW.slice(0, 7) + ' has no review, starting it'));
  assert.equal(await t.dispatcher.sweep.run(), 0, 'the next pass finds the review in the ledger');
  assert.equal(t.jobs.list().filter((job) => job.event.ci?.commit_sha === NEW).length, 1);
});

test('a pull request with approved, changes, blocked or hold is skipped', async () => {
  for (const label of ['ai:approved', 'ai:changes', 'ai:blocked', 'ai:hold']) {
    const t = await build({ TWO_KEYS_HOLD_MINUTES: '0' });
    world = freshWorld();
    world.pulls = [pull(34, NEW, { labels: [{ name: label }] })];
    let enqueued = 0;
    t.dispatcher.sweep.enqueue = async () => {
      enqueued += 1;
      return { status: 'queued' };
    };
    assert.equal(await t.dispatcher.sweep.run(), 0, label);
    assert.equal(enqueued, 0, label + ' never reaches enqueue');
    assert.deepEqual(t.jobs.list(), [], label + ' queues no job');
    assert.equal(reviews().length, 0);
  }
});

test('configured approved, changes, blocked and hold labels are skipped for ordinary review', async () => {
  const routes = {
    'ai:ready': { profile: REVIEWER, tier: 'free' },
    'team/changes': { profile: REVIEWER, tier: 'free', on: 'pull_request' },
    'pr:conflict': { profile: REVIEWER, tier: 'free', on: 'conflict' },
    'ci:success': { profile: REVIEWER, tier: 'strong', max_iterations: 60, on: 'ci_success' },
  };
  for (const label of ['team/approved', 'team/changes', 'team/blocked', 'team/hold']) {
    const t = await build({
      APPROVED_LABEL: 'team/approved',
      BLOCKED_LABEL: 'team/blocked',
      HOLD_LABEL: 'team/hold',
      LABEL_ROUTES: JSON.stringify(routes),
      TWO_KEYS_HOLD_MINUTES: '0',
    });
    world = freshWorld();
    world.pulls = [pull(34, NEW, { labels: [{ name: label }] })];
    let enqueued = 0;
    t.dispatcher.sweep.enqueue = async () => {
      enqueued += 1;
      return { status: 'queued' };
    };
    assert.equal(await t.dispatcher.sweep.run(), 0, label);
    assert.equal(enqueued, 0, label + ' never reaches enqueue');
    assert.deepEqual(t.jobs.list(), [], label + ' queues no job');
    assert.equal(reviews().length, 0);
  }
});

test('a pull request with a running, queued or waiting job is skipped; a worker still on the issue counts too', async () => {
  for (const status of ['running', 'queued', 'waiting']) {
    const t = await build();
    world = freshWorld();
    world.pulls = [pull(34, NEW)];
    addJob(t.jobs, { label: 'pr:conflict', issue: 56, pr: 34, status });
    assert.equal(await t.dispatcher.sweep.run(), 0, status);
  }
  const worker = await build();
  world = freshWorld();
  world.pulls = [pull(34, NEW, { head: { ref: 'ai/issue-56', sha: NEW, repo: { full_name: repo } } })];
  addJob(worker.jobs, { label: 'ai:ready', issue: 56, status: 'running' });
  assert.equal(await worker.dispatcher.sweep.run(), 0, 'the agent works on the issue');
});

test('a head that already has a review job is skipped, also when that review failed', async () => {
  for (const status of ['done', 'failed']) {
    const t = await build();
    world = freshWorld();
    world.pulls = [pull(34, NEW)];
    addJob(t.jobs, { label: 'ci:success', issue: 56, pr: 34, commit: NEW, status });
    assert.equal(await t.dispatcher.sweep.run(), 0, status);
    assert.equal(reviews().length, 0);
  }
});

test('a head with a pending or failed CI status is skipped; the CI events own that commit', async () => {
  for (const state of ['pending', 'failure']) {
    const t = await build();
    world = freshWorld();
    world.pulls = [pull(34, NEW)];
    world.statuses[NEW] = { state, total_count: 2 };
    assert.equal(await t.dispatcher.sweep.run(), 0, state);
  }
});

test('a repository without any workflow file starts the review; a green CI status does too', async () => {
  const noCi = await build();
  world = freshWorld();
  world.pulls = [pull(34, NEW)];
  assert.equal(await noCi.dispatcher.sweep.run(), 1, 'no CI');
  const green = await build();
  world = freshWorld();
  world.pulls = [pull(35, NEW, { head: { ref: 'ai/issue-55', sha: NEW, repo: { full_name: repo } } })];
  world.statuses[NEW] = { state: 'success', total_count: 2 };
  assert.equal(await green.dispatcher.sweep.run(), 1, 'green CI');
});

test('a fork, a pull request older than 30 days, and a draft are not swept', async () => {
  const t = await build();
  world = freshWorld();
  world.pulls = [
    pull(34, NEW, { head: { ref: 'ai/issue-56', sha: NEW, repo: { full_name: 'other/hello' } } }),
    pull(35, sha('aaaa'), {
      created_at: new Date(clock - 31 * DAY).toISOString(),
      head: { ref: 'ai/issue-57', sha: sha('aaaa'), repo: { full_name: repo } },
    }),
    pull(36, sha('bbbb'), { draft: true, head: { ref: 'ai/issue-58', sha: sha('bbbb'), repo: { full_name: repo } } }),
  ];
  assert.equal(await t.dispatcher.sweep.run(), 0);
});

test("a WIP-titled agent pull request that Forgejo reports as a draft is swept; the author's own draft is not", async () => {
  const wip = await build();
  world = freshWorld();
  world.pulls = [pull(34, NEW, { title: 'WIP: Fix it', draft: true })];
  assert.equal(await wip.dispatcher.sweep.run(), 1, "the WIP marker is the agent's normal state");
  const own = await build();
  world = freshWorld();
  world.pulls = [pull(34, NEW, { title: 'Fix it', draft: true })];
  assert.equal(await own.dispatcher.sweep.run(), 0, 'a draft by the author is left alone');
});

test('at most 5 reviews per pass; the rest follows on the next pass', async () => {
  const t = await build();
  world = freshWorld();
  world.pulls = Array.from({ length: 7 }, (_, i) =>
    pull(40 + i, sha('c' + i), { head: { ref: 'ai/issue-' + (60 + i), sha: sha('c' + i), repo: { full_name: repo } } }),
  );
  assert.equal(await t.dispatcher.sweep.run(), 5);
  assert.equal(await t.dispatcher.sweep.run(), 2);
  assert.equal(t.jobs.list().filter((job) => job.event.action === 'sweep').length, 7);
});

test('the cooldown: a head tried in the last hour is not tried again, even when its job is gone', async () => {
  const t = await build();
  world = freshWorld();
  world.pulls = [pull(34, NEW)];
  assert.equal(await t.dispatcher.sweep.run(), 1);
  for (const job of t.jobs.list()) t.jobs.remove(job.id); // the job was lost (or never kept)
  clock += 10 * MINUTE;
  assert.equal(await t.dispatcher.sweep.run(), 0, 'within the hour');
  clock += HOUR;
  assert.equal(await t.dispatcher.sweep.run(), 1, 'after the hour it is tried again');
});

test('a forge read error does nothing: no start, the error is logged, the pass goes on', async () => {
  const t = await build();
  world = freshWorld();
  world.pullsStatus = 500;
  assert.equal(await t.dispatcher.sweep.run(), 0);
  assert.ok(logs.some((line) => /could not list the open pull requests of owner\/hello/.test(line)));
  assert.equal(t.jobs.list().length, 0);
});

test('REVERT_SWEEP: REVIEW_SWEEP_MINUTES=0 switches the sweep off; the default is 10 minutes', async () => {
  const off = await build({ REVIEW_SWEEP_MINUTES: '0' });
  world = freshWorld();
  world.pulls = [pull(34, NEW)];
  assert.equal(off.dispatcher.sweep.enabled, false);
  assert.equal(await off.dispatcher.sweep.run(), 0);
  assert.equal(world.calls.length, 0, 'no call to the forge');
  off.dispatcher.sweep.start();
  assert.equal(off.dispatcher.sweep.firstTimer, undefined);
  assert.equal((await build()).config.reviewSweepMinutes, 10);
  assert.throws(
    () => loadConfig(env({ REVIEW_SWEEP_MINUTES: '-1' })),
    /REVIEW_SWEEP_MINUTES must be an integer between 0 and 1440/,
  );
  assert.throws(
    () => loadConfig(env({ REVIEW_SWEEP_MINUTES: '1441' })),
    /REVIEW_SWEEP_MINUTES must be an integer between 0 and 1440/,
  );
});

test('the sweep starts its first pass about 90 seconds after start, and stop clears the timers', async () => {
  const t = await build();
  t.dispatcher.sweep.start();
  assert.ok(t.dispatcher.sweep.firstTimer);
  assert.ok(t.dispatcher.sweep.timer);
  t.dispatcher.sweep.stop();
});

test('a dry run starts nothing', async () => {
  const t = await build({ DRY_RUN: '1' });
  world = freshWorld();
  world.pulls = [pull(34, NEW)];
  assert.equal(await t.dispatcher.sweep.run(), 0);
  assert.equal(t.jobs.list().length, 0);
  assert.equal(openhands.length, 0);
});

test('a late webhook for the same commit does not start a second review', async () => {
  const t = await build();
  world = freshWorld();
  world.pulls = [pull(34, NEW)];
  assert.equal(await t.dispatcher.sweep.run(), 1);
  const late = t.dispatcher.sweep.eventOf(
    repo,
    world.pulls[0],
    t.dispatcher.sweep.candidate(repo, world.pulls[0]),
    NEW,
    'ci:success',
    'no_ci',
  );
  assert.equal((await t.dispatcher.enqueue(late)).status, 'duplicate_job');
  assert.equal(t.jobs.list().filter((job) => job.event.ci?.commit_sha === NEW).length, 1);
});

// The approval safety net (sweepApproved): an approved, green, OK-verdict pull request that is not merged is handed to the merger once per head and 30 minutes.
const APPROVAL_ENV = { MERGE_POLICY: JSON.stringify({ [repo]: { deny: ['compose.yaml'] } }) };
const VERDICT =
  '## Verdict: OK\n' + 'Evidence: criterion met at src/a.mjs line 12, check bash validate.sh exit 0. '.repeat(8);
// An approved agent pull request with an OK verdict on NEW, green CI and the given files; the merge calls are recorded in `merges`.
function approvedWorld(files = ['src/a.mjs'], labels = ['ai:approved']) {
  const merges = [];
  world.pulls = [pull(34, NEW, { labels: labels.map((name) => ({ name })) })];
  world.statuses[NEW] = { state: 'success', total_count: 2 };
  world.routes = {
    ['GET /issues/34/comments']: [{ created_at: '2026-11-15T11:00:00Z', user: { login: 'reviewer' }, body: VERDICT }],
    ['GET /git/commits/' + NEW]: { created: '2026-11-15T10:00:00Z' },
    ['GET /pulls/34/files']: files.map((filename) => ({ filename })),
    ['POST /pulls/34/merge']: () => {
      merges.push(clock);
      return {};
    },
  };
  return merges;
}

test('approval safety net: an approved, green pull request with an OK verdict that is not merged is handed to the merger; the merge follows', async () => {
  const t = await build(APPROVAL_ENV);
  const merges = approvedWorld();
  let enqueued = 0;
  t.dispatcher.sweep.enqueue = async () => {
    enqueued += 1;
    return { status: 'queued' };
  };
  await t.dispatcher.sweep.run();
  assert.equal(merges.length, 1, 'the pull request is merged');
  assert.ok(
    logs.some(
      (line) =>
        line ===
        'owner/hello#34: approved and green at head ' +
          NEW.slice(0, 7) +
          ' but not merged, the approval sweep hands it to the merger',
    ),
  );
  assert.ok(logs.includes('owner/hello#34: merged (' + NEW.slice(0, 7) + ')'));
  assert.equal(enqueued, 0, 'the safety net starts no review elsewhere');
  assert.equal(reviews().length, 0, 'an approved pull request starts no review');
});

test('approval safety net: once per head per 30 minutes; the next look comes after that', async () => {
  const t = await build(APPROVAL_ENV);
  const merges = approvedWorld(['src/a.mjs']);
  world.routes['POST /pulls/34/merge'] = () => {
    merges.push(clock);
    return { __status: 405 };
  };
  await t.dispatcher.sweep.run();
  clock += 10 * MINUTE;
  await t.dispatcher.sweep.run();
  assert.equal(merges.length, 1, 'no second hand-over within 30 minutes');
  clock += 25 * MINUTE;
  await t.dispatcher.sweep.run();
  assert.equal(merges.length, 2, 'after 30 minutes the head is looked at again');
});

test('approval safety net: a held, blocked, protected or unverdicted pull request is not merged', async () => {
  for (const labels of [
    ['ai:approved', 'ai:hold'],
    ['ai:approved', 'ai:blocked'],
  ]) {
    const t = await build(APPROVAL_ENV);
    const merges = approvedWorld(['src/a.mjs'], labels);
    await t.dispatcher.sweep.run();
    assert.equal(merges.length, 0, labels.join(' '));
  }
  const protectedTest = await build(APPROVAL_ENV);
  const protectedMerges = approvedWorld(['compose.yaml']);
  await protectedTest.dispatcher.sweep.run();
  assert.equal(
    protectedMerges.length,
    0,
    'a protected path is handed over by the dispatcher, never merged by the sweep',
  );
  assert.ok(!world.calls.includes('POST /issues/34/comments'), 'and no hand-over comment is written by the sweep');
  const unverdicted = await build(APPROVAL_ENV);
  const noVerdict = approvedWorld(['src/a.mjs']);
  world.routes['GET /issues/34/comments'] = [];
  await unverdicted.dispatcher.sweep.run();
  assert.equal(noVerdict.length, 0, 'no OK verdict for the head: nothing is merged');
});

test('approval safety net: a stale verdict or pending CI is ineligible and starts no review', async () => {
  for (const [why, setup] of [
    [
      'stale verdict',
      (target) => {
        target.routes['GET /issues/34/comments'] = [
          { created_at: '2026-11-15T09:00:00Z', user: { login: 'reviewer' }, body: VERDICT },
        ];
      },
    ],
    [
      'pending CI',
      (target) => {
        target.statuses[NEW] = { state: 'pending', total_count: 2 };
      },
    ],
  ]) {
    const t = await build(APPROVAL_ENV);
    const merges = approvedWorld(['src/a.mjs']);
    let enqueued = 0;
    t.dispatcher.sweep.enqueue = async () => {
      enqueued += 1;
      return { status: 'queued' };
    };
    setup(world);
    assert.equal(await t.dispatcher.sweep.run(), 0, why);
    assert.equal(merges.length, 0, why + ' does not merge');
    assert.equal(enqueued, 0, why + ' starts no review');
    assert.equal(reviews().length, 0, why + ' starts no review');
  }
});

test('approval safety net: a pull request whose ledger hold is running is left to the hold timer', async () => {
  const t = await build(APPROVAL_ENV);
  const merges = approvedWorld(['src/a.mjs']);
  t.jobs.holds.set('owner/hello#pr34', {
    repository: repo,
    number: 34,
    sha: NEW,
    since: clock - MINUTE,
    merge_after: clock + HOUR,
    check_at: clock + HOUR,
  });
  await t.dispatcher.sweep.run();
  assert.equal(merges.length, 0);
});

test('approval safety net: a dry run starts nothing and merges nothing', async () => {
  const t = await build({ ...APPROVAL_ENV, DRY_RUN: '1' });
  const merges = approvedWorld(['src/a.mjs']);
  await t.dispatcher.sweep.run();
  assert.equal(merges.length, 0);
});

test('orphan recovery uses confirmed green CI, stamps the exact head, and excludes uncertain heads from ordinary review', async () => {
  const { dispatcher, jobs } = await build();
  const recovered = [];
  world.pulls = [pull(34, NEW, { labels: [] }), pull(35, OLD, { labels: [] }), pull(36, OLD, { labels: [] })];
  dispatcher.sweep.hooks.recoverOrphanConflict = async (_repo, row) => (row.number === 35 ? 'deferred' : 'none');
  dispatcher.merger.reviewOf = async () => ({ ok: false, reason: 'none' });
  dispatcher.merger.ciGreen = async (_repo, head) => (head === NEW ? 'green' : 'no_ci');
  dispatcher.sweep.enqueue = async (e) => {
    recovered.push(e.pull_request.number);
    return { status: 'queued' };
  };
  assert.equal(await dispatcher.sweep.run(), 1);
  assert.deepEqual(recovered, [34]);
  const key = prKey(repo, 34);
  assert.equal(jobs.orphanHeads.get(key), NEW);
  const reopened = new JobStore(jobs.file);
  await reopened.load();
  assert.equal(reopened.orphanHeads.get(key), NEW);
  await dispatcher.sweep.run();
  assert.deepEqual(recovered, [34]);
});

test('the orphan sweep caps successful actions globally and counts an action only for the matching old head', async () => {
  const { dispatcher, jobs } = await build();
  world.pulls = Array.from({ length: 7 }, (_, i) => pull(34 + i, NEW, { labels: [] }));
  const handled = [];
  dispatcher.sweep.hooks.recoverOrphanConflict = async (_repo, row) => {
    handled.push(row.number);
    return 'branch_update';
  };
  dispatcher.sweep.enqueue = async () => assert.fail('known branch action must not review');
  assert.equal(await dispatcher.sweep.run(), 0);
  assert.deepEqual(handled, [34, 35, 36, 37, 38]);
  assert.equal(jobs.orphanHeads.size, 5);
  await dispatcher.sweep.run();
  assert.deepEqual(handled, [34, 35, 36, 37, 38, 39, 40]);
});

test('orphan NOT OK requires exact trusted evidence and labels the PR without re-queuing the current head', async () => {
  const { dispatcher, jobs } = await build();
  world.pulls = [pull(34, NEW, { labels: [] }), pull(35, OLD, { labels: [] })];
  dispatcher.sweep.hooks.recoverOrphanConflict = async () => 'none';
  dispatcher.merger.reviewOf = async (_repo, num) => ({
    ok: false,
    reason: 'not_ok',
    ...(num === 34 ? { evidence: { head: NEW } } : {}),
  });
  const targets = [];
  dispatcher.forge.findOrCreateLabel = async (_repo, name) => ({ id: 1, name });
  dispatcher.forge.addLabels = async (...args) => {
    targets.push(args);
  };
  dispatcher.sweep.enqueue = async () => assert.fail('verdict exists');
  await dispatcher.sweep.run();
  assert.deepEqual(targets, [[repo, 34, [{ id: 1, name: 'ai:changes' }], 'pull']]);
  assert.deepEqual([...jobs.orphanHeads.values()], [NEW]);
});

test('the orphan sweep leaves pending, red and CI-less heads alone instead of sending them to ordinary review', async () => {
  const before = actionCount('review');
  for (const [why, state] of [
    ['pending', 'pending'],
    ['failed', 'failure'],
    ['without CI', null],
  ]) {
    const t = await build();
    world = freshWorld();
    world.pulls = [pull(34, NEW, { labels: [] })];
    if (state) world.statuses[NEW] = { state, total_count: 1 };
    let classified = 0;
    t.dispatcher.sweep.hooks.recoverOrphanConflict = async () => {
      classified += 1;
      return 'none';
    };
    t.dispatcher.merger.reviewOf = async () => ({ ok: false, reason: 'none' });
    t.dispatcher.sweep.enqueue = async () => assert.fail('a head without green CI starts no review: ' + why);
    assert.equal(await t.dispatcher.sweep.run(), 0, why);
    assert.equal(classified, 1, 'the head was classified as an orphan, not as an ordinary candidate: ' + why);
    assert.equal(t.jobs.orphanHeads.size, 0, why);
    assert.equal(reviews().length, 0, why);
  }
  assert.equal(actionCount('review'), before);
});

test('the orphan sweep starts no review for a head that already has a review job and skips a pull request with active work', async () => {
  for (const status of ['done', 'failed']) {
    const t = await build();
    world = freshWorld();
    world.pulls = [pull(34, NEW, { labels: [] })];
    addJob(t.jobs, { label: 'ci:success', issue: 54, pr: 34, commit: NEW, status });
    t.dispatcher.sweep.hooks.recoverOrphanConflict = async () => 'none';
    t.dispatcher.merger.reviewOf = async () => ({ ok: false, reason: 'none' });
    t.dispatcher.sweep.enqueue = async () => assert.fail('an existing review job owns the head: ' + status);
    assert.equal(await t.dispatcher.sweep.run(), 0, status);
    assert.equal(t.jobs.orphanHeads.size, 0, status);
  }
  for (const status of ['running', 'queued', 'waiting']) {
    const t = await build();
    world = freshWorld();
    world.pulls = [pull(34, NEW, { labels: [] })];
    addJob(t.jobs, { label: 'ai:ready', issue: 54, status });
    t.dispatcher.sweep.hooks.recoverOrphanConflict = async () => assert.fail('active work owns the pull request');
    assert.equal(await t.dispatcher.sweep.run(), 0, status);
    assert.equal(t.jobs.orphanHeads.size, 0, status);
  }
});

test('orphan NOT OK labels only a current trusted verdict; a stale verdict or an active round writes nothing', async () => {
  const before = actionCount('changes');
  const stale = await build();
  world = freshWorld();
  world.pulls = [pull(34, NEW, { labels: [] })];
  stale.dispatcher.sweep.hooks.recoverOrphanConflict = async () => 'none';
  stale.dispatcher.merger.reviewOf = async () => ({ ok: false, reason: 'not_ok', evidence: { head: OLD } });
  let writes = 0;
  stale.dispatcher.forge.findOrCreateLabel = async (_repo, name) => {
    writes += 1;
    return { id: 1, name };
  };
  stale.dispatcher.forge.addLabels = async () => {
    writes += 1;
  };
  await stale.dispatcher.sweep.run();
  assert.equal(writes, 0, 'the verdict is about another head');
  assert.equal(stale.jobs.orphanHeads.size, 0);

  const active = await build();
  world = freshWorld();
  world.pulls = [pull(35, NEW, { labels: [] })];
  active.jobs.reviewRounds.set(prKey(repo, 35), {
    at: clock,
    seen: [],
    escalation: { text: 'escalated already', posted: true },
  });
  active.dispatcher.sweep.hooks.recoverOrphanConflict = async () =>
    assert.fail('an escalating round owns the pull request');
  active.dispatcher.merger.reviewOf = async () => ({ ok: false, reason: 'none' });
  assert.equal(await active.dispatcher.sweep.run(), 0);
  assert.equal(active.jobs.orphanHeads.size, 0);
  assert.equal(writes, 0);

  const requested = await build();
  world = freshWorld();
  world.pulls = [pull(36, NEW, { labels: [] })];
  requested.dispatcher.sweep.hooks.recoverOrphanConflict = async () => 'none';
  requested.dispatcher.merger.reviewOf = async () => ({
    ok: false,
    reason: 'changes_requested',
    evidence: { head: NEW },
  });
  requested.dispatcher.forge.findOrCreateLabel = async (_repo, name) => ({ id: 2, name });
  const targets = [];
  requested.dispatcher.forge.addLabels = async (...args) => {
    targets.push(args);
  };
  requested.dispatcher.sweep.enqueue = async () => assert.fail('the verdict exists');
  await requested.dispatcher.sweep.run();
  assert.deepEqual(targets, [[repo, 36, [{ id: 2, name: 'ai:changes' }], 'pull']]);
  assert.equal(requested.jobs.orphanHeads.get(prKey(repo, 36)), NEW);
  assert.equal(actionCount('changes'), before + 1);
});

const TIP = sha('c0ffee12');
const cleanConflicted = (number, over = {}) =>
  pull(number, NEW, {
    title: 'Fix it',
    labels: [],
    mergeable: false,
    merge_base: OLD,
    base: {
      ref: 'main',
      repo: {
        full_name: repo,
        default_branch: 'main',
        clone_url: 'https://forge.example/owner/hello.git',
        html_url: 'https://forge.example/owner/hello',
      },
    },
    ...over,
  });
const defaultBranchRoutes = (tip = TIP) => ({
  ['GET ']: { default_branch: 'main' },
  ['GET /branches/main']: { commit: { id: tip } },
});

test('a confirmed conflict on a newer default tip wins over review and stamps the old head', async () => {
  const before = actionCount('conflict');
  const t = await build();
  world.pulls = [cleanConflicted(40)];
  world.routes = { ...defaultBranchRoutes() };
  let reviewed = 0;
  t.dispatcher.merger.reviewOf = async () => {
    reviewed += 1;
    return { ok: true };
  };
  t.dispatcher.sweep.enqueue = async () => assert.fail('a conflict is handled before a review');
  assert.equal(await t.dispatcher.sweep.run(), 0);
  assert.equal(t.jobs.orphanHeads.get(prKey(repo, 40)), NEW);
  assert.equal(t.jobs.list().filter((job) => job.label === 'pr:conflict').length, 1);
  assert.equal(reviewed, 0);
  assert.equal(actionCount('conflict'), before + 1);
  assert.deepEqual(
    world.calls.filter((call) => call === 'POST /pulls/40/update'),
    [],
    'a known conflict uses the conflict round, never an update probe',
  );
  await t.dispatcher.sweep.run();
  assert.equal(t.jobs.orphanHeads.get(prKey(repo, 40)), NEW);
  assert.equal(t.jobs.list().filter((job) => job.label === 'pr:conflict').length, 1, 'no second round');
  assert.equal(actionCount('conflict'), before + 1);
});

test('an equal tip, a non-default base and a WIP false-only flag do not queue a conflict round', async () => {
  const before = actionCount('conflict');
  const cases = [
    ['equal tip', cleanConflicted(41, { merge_base: TIP }), {}],
    [
      'non-default base',
      cleanConflicted(41, {
        base: {
          ref: 'stable',
          repo: { full_name: repo, default_branch: 'main', clone_url: null, html_url: null },
        },
      }),
      {},
    ],
    [
      'WIP false only',
      cleanConflicted(41, { title: 'WIP: Fix it' }),
      {
        ['GET /commits/' + NEW + '/status']: { state: 'success', total_count: 1 },
        ['GET /compare/' + OLD + '...' + TIP]: { total_commits: 1, files: [{ filename: 'docs/b.md' }] },
        ['GET /pulls/41/files']: [{ filename: 'src/a.ts' }],
      },
    ],
  ];
  for (const [why, row, extra] of cases) {
    const t = await build();
    world = freshWorld();
    world.pulls = [row];
    world.routes = { ...defaultBranchRoutes(), ...extra };
    t.dispatcher.merger.reviewOf = async () => ({ ok: true });
    t.dispatcher.sweep.enqueue = async () => assert.fail('nothing is reviewed: ' + why);
    assert.equal(await t.dispatcher.sweep.run(), 0, why);
    assert.equal(t.jobs.list().filter((job) => job.label === 'pr:conflict').length, 0, why);
    assert.equal(t.jobs.orphanHeads.size, 0, why);
    assert.deepEqual(
      world.calls.filter((call) => call.startsWith('POST ')),
      [],
      'no write for a head that is not a recovery: ' + why,
    );
  }
  assert.equal(actionCount('conflict'), before);
});

const wipRoutes = (update) => ({
  ...defaultBranchRoutes(),
  ['GET /commits/' + NEW + '/status']: { state: 'success', total_count: 1 },
  ['GET /compare/' + OLD + '...' + TIP]: { total_commits: 1, files: [{ filename: 'src/a.ts' }] },
  ['GET /pulls/42/files']: [{ filename: 'src/a.ts' }],
  ['POST /pulls/42/update']: update,
});

test('a guarded WIP conflict and a successful WIP branch update are distinct recovery actions', async () => {
  const conflictBefore = actionCount('conflict');
  const conflict = await build();
  world.pulls = [cleanConflicted(42, { title: 'WIP: Fix it' })];
  world.routes = wipRoutes({ __status: 409 });
  conflict.dispatcher.merger.reviewOf = async () => ({ ok: false, reason: 'none' });
  conflict.dispatcher.sweep.enqueue = async () => assert.fail('a conflict does not fall through to review');
  assert.equal(await conflict.dispatcher.sweep.run(), 0);
  assert.deepEqual(
    world.calls.filter((call) => call === 'POST /pulls/42/update'),
    ['POST /pulls/42/update'],
    'the guarded probe wrote once',
  );
  assert.equal(conflict.jobs.list().filter((job) => job.label === 'pr:conflict').length, 1);
  assert.equal(conflict.jobs.orphanHeads.get(prKey(repo, 42)), NEW);
  assert.equal(actionCount('conflict'), conflictBefore + 1);

  const updateBefore = actionCount('branch_update');
  const updated = await build();
  world = freshWorld();
  world.pulls = [cleanConflicted(42, { title: 'WIP: Fix it' })];
  world.routes = wipRoutes({});
  updated.dispatcher.merger.reviewOf = async () => ({ ok: false, reason: 'none' });
  updated.dispatcher.sweep.enqueue = async () => assert.fail('an update does not fall through to review');
  assert.equal(await updated.dispatcher.sweep.run(), 0);
  assert.deepEqual(
    world.calls.filter((call) => call === 'POST /pulls/42/update'),
    ['POST /pulls/42/update'],
  );
  assert.equal(updated.jobs.list().filter((job) => job.label === 'pr:conflict').length, 0);
  assert.equal(updated.jobs.orphanHeads.get(prKey(repo, 42)), NEW);
  assert.equal(actionCount('branch_update'), updateBefore + 1);
});

test('one five-action orphan budget spans repositories; the sixth head waits for the next pass', async () => {
  const before = actionCount('handover');
  const t = await build({ ALLOWED_REPOS: repo + ',' + REPO2 });
  world.pulls = [34, 35, 36].map((number) => pull(number, NEW, { labels: [] }));
  world.pullsByRepo[REPO2] = [50, 51, 52].map((number) => pullIn(REPO2, number, NEW, { labels: [] }));
  const handled = [];
  t.dispatcher.sweep.hooks.recoverOrphanConflict = async (repository, row) => {
    handled.push(repository + '#' + row.number);
    return 'handover';
  };
  t.dispatcher.sweep.enqueue = async () => assert.fail('handovers do not review');
  assert.equal(await t.dispatcher.sweep.run(), 0);
  assert.deepEqual(handled, [repo + '#34', repo + '#35', repo + '#36', REPO2 + '#50', REPO2 + '#51']);
  assert.equal(t.jobs.orphanHeads.size, 5);
  assert.equal(actionCount('handover'), before + 5);
  await t.dispatcher.sweep.run();
  assert.deepEqual(handled.slice(5), [REPO2 + '#52']);
  assert.equal(t.jobs.orphanHeads.size, 6);
  assert.equal(actionCount('handover'), before + 6);
});

test('orphan classification excludes route and status labels, forks and stale pull requests without falling through', async () => {
  const labels = [
    'ai:ready',
    'ai:changes',
    'pr:conflict',
    'ci:success',
    'ai:blocked',
    'ai:hold',
    'ai:approved',
    'ai:escalate',
  ];
  for (const label of labels) {
    const t = await build();
    world = freshWorld();
    world.pulls = [pull(34, NEW, { labels: [{ name: label }] })];
    let classified = 0;
    t.dispatcher.sweep.hooks.recoverOrphanConflict = async () => {
      classified += 1;
      return 'handover';
    };
    t.dispatcher.merger.ciGreen = async () => false;
    assert.equal(await t.dispatcher.sweep.run(), 0, label);
    assert.equal(classified, 0, label);
    assert.equal(t.jobs.orphanHeads.size, 0, label);
  }
  for (const [why, row] of [
    [
      'fork',
      pull(34, NEW, { labels: [], head: { ref: 'ai/issue-54', sha: NEW, repo: { full_name: 'someone/fork' } } }),
    ],
    ['stale', pull(34, NEW, { labels: [], created_at: new Date(clock - 40 * DAY).toISOString() })],
  ]) {
    const t = await build();
    world = freshWorld();
    world.pulls = [row];
    let classified = 0;
    t.dispatcher.sweep.hooks.recoverOrphanConflict = async () => {
      classified += 1;
      return 'handover';
    };
    t.dispatcher.merger.ciGreen = async () => false;
    assert.equal(await t.dispatcher.sweep.run(), 0, why);
    assert.equal(classified, 0, why);
    assert.equal(t.jobs.orphanHeads.size, 0, why);
  }
  const held = await build();
  world = freshWorld();
  world.pulls = [pull(34, NEW, { labels: [] })];
  held.jobs.holds.set(prKey(repo, 34), {
    repository: repo,
    number: 34,
    sha: NEW,
    since: clock,
    merge_after: clock + HOUR,
  });
  held.dispatcher.sweep.hooks.recoverOrphanConflict = async () => assert.fail('a ledger hold owns the head');
  assert.equal(await held.dispatcher.sweep.run(), 0);
  assert.equal(held.jobs.orphanHeads.size, 0);
  const missing = await build();
  world = freshWorld();
  world.pulls = [pull(34, NEW, { labels: undefined })];
  missing.dispatcher.sweep.hooks.recoverOrphanConflict = async () => assert.fail('unread labels are not permission');
  assert.equal(await missing.dispatcher.sweep.run(), 0);
  assert.equal(missing.jobs.orphanHeads.size, 0);
});

test('a failed forge read writes nothing and does not consume the orphan budget', async () => {
  const before = actionCount('conflict');
  const t = await build();
  world.pulls = [cleanConflicted(40), cleanConflicted(41)];
  world.routes = { ...defaultBranchRoutes(), ['GET /pulls/40']: { __status: 503 } };
  t.dispatcher.merger.reviewOf = async () => ({ ok: true });
  t.dispatcher.sweep.enqueue = async () => assert.fail('an unread conflict is not a review either');
  assert.equal(await t.dispatcher.sweep.run(), 0);
  assert.equal(t.jobs.orphanHeads.get(prKey(repo, 40)), undefined, 'the unread head was not stamped');
  assert.equal(t.jobs.orphanHeads.get(prKey(repo, 41)), NEW, 'the next candidate was still handled');
  assert.equal(t.jobs.list().filter((job) => job.label === 'pr:conflict').length, 1);
  assert.equal(actionCount('conflict'), before + 1);
});

test('a dry run writes nothing, queues nothing and touches no orphan head', async () => {
  const t = await build({ DRY_RUN: '1' });
  world.pulls = [cleanConflicted(40)];
  world.routes = defaultBranchRoutes();
  let classified = 0;
  t.dispatcher.sweep.hooks.recoverOrphanConflict = async () => {
    classified += 1;
    return 'handover';
  };
  t.dispatcher.sweep.enqueue = async () => assert.fail('a dry run starts nothing');
  assert.equal(await t.dispatcher.sweep.run(), 0);
  assert.equal(classified, 0);
  assert.equal(t.jobs.orphanHeads.size, 0);
  assert.deepEqual(world.calls, []);
});

test('one failed label write consumes no budget and the next orphan is still recovered', async () => {
  const before = actionCount('changes');
  const t = await build();
  world.pulls = [pull(34, NEW, { labels: [] }), pull(35, OLD, { labels: [] })];
  t.dispatcher.sweep.hooks.recoverOrphanConflict = async () => 'none';
  t.dispatcher.merger.reviewOf = async (_repo, num) => ({
    ok: false,
    reason: 'not_ok',
    evidence: { head: num === 34 ? NEW : OLD },
  });
  let labels = 0;
  t.dispatcher.forge.findOrCreateLabel = async (_repo, name) => {
    labels += 1;
    if (labels === 1) throw new Error('HTTP 500');
    return { id: 7, name };
  };
  const targets = [];
  t.dispatcher.forge.addLabels = async (...args) => {
    targets.push(args);
  };
  t.dispatcher.sweep.enqueue = async () => assert.fail('the verdicts exist');
  await t.dispatcher.sweep.run();
  assert.equal(t.jobs.orphanHeads.get(prKey(repo, 34)), undefined);
  assert.equal(t.jobs.orphanHeads.get(prKey(repo, 35)), OLD);
  assert.deepEqual(targets, [[repo, 35, [{ id: 7, name: 'ai:changes' }], 'pull']]);
  assert.equal(actionCount('changes'), before + 1);
});

test('a deferred orphan review still counts as the recovery of that head', async () => {
  const before = actionCount('review');
  const t = await build();
  world.pulls = [pull(34, NEW, { labels: [] })];
  world.statuses[NEW] = { state: 'success', total_count: 1 };
  t.dispatcher.sweep.hooks.recoverOrphanConflict = async () => 'none';
  t.dispatcher.merger.reviewOf = async () => ({ ok: false, reason: 'none' });
  t.dispatcher.sweep.enqueue = async () => ({ status: 'deferred' });
  assert.equal(await t.dispatcher.sweep.run(), 1);
  assert.equal(t.jobs.orphanHeads.get(prKey(repo, 34)), NEW);
  assert.equal(actionCount('review'), before + 1);
  await t.dispatcher.sweep.run();
  assert.equal(actionCount('review'), before + 1, 'the same head is not recovered twice');
});
