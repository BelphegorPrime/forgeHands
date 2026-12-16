// @ts-nocheck -- fixtures and fakes are deliberately loose; src/ is checked strictly.

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import { normalizeEvent } from '#src/webhook/events.js';

const repo = 'owner/hello';
const api = '/api/v1/repos/' + repo;
const key = repo + '#10:epic:done';
const oldSha = 'a'.repeat(40);
const headSha = 'b'.repeat(40);
const routes = {
  'ai:plan': { profile: '11111111-1111-4111-8111-111111111111' },
  'epic:done': { profile: '22222222-2222-4222-8222-222222222222', on: 'epic_done' },
};

function comment(id = 1, login = 'MARCEL') {
  return normalizeEvent(
    'issue_comment',
    {
      action: 'created',
      repository: { full_name: repo, default_branch: 'stale', clone_url: 'https://forge.example/owner/hello.git' },
      issue: { number: 10, labels: [{ name: 'ai:plan' }] },
      comment: { id, user: { login } },
    },
    new Set([repo]),
    [],
    { comments: { human: 'marcel' } },
  );
}

async function setup(t, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-epic-request-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const config = loadConfig({
    FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
    OPENHANDS_API_URL: 'http://openhands:8000/',
    OPENHANDS_API_KEY: 'k'.repeat(24),
    ALLOWED_REPOS: repo,
    HUMAN_LOGIN: 'marcel',
    TICKET_PREFLIGHT: '0',
    REVIEW_SWEEP_MINUTES: '0',
    EPIC_GAP_REPLAN: '1',
    ERROR_RETRIES: '0',
    AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL',
    FORGE_TOKEN: 'forge-token',
    FORGE_URL: 'https://forge.example',
    DATA_FILE: join(dir, 'deliveries.json'),
    LABEL_ROUTES: JSON.stringify(routes),
    ...extra,
  });
  const file = join(dir, 'jobs.json');
  const jobs = new JobStore(file);
  await jobs.load();
  let clock = Date.now();
  let finished = false;
  const logs = [];
  const forgeCalls = [];
  const ohCalls = [];
  const issue = { number: 10, state: 'open', title: 'Epic', labels: [{ name: 'ai:plan' }] };
  const dependencies = [{ number: 11, state: 'closed', title: 'Part one' }];
  const responses = new Map([
    [api, { default_branch: 'release/current' }],
    [api + '/issues/10', issue],
    [api + '/issues/10/dependencies', dependencies],
    [api + '/issues/10/labels', [{ id: 1, name: 'ai:plan' }]],
    [api + '/branches/release%2Fcurrent', { commit: { id: headSha } }],
    ['/api/v1/user', { login: 'agent' }],
    [
      api + '/issues/10/comments',
      () => [
        { created_at: new Date(clock).toISOString(), user: { login: 'agent' }, body: 'Not met:\n- One missing check' },
      ],
    ],
  ]);
  const send = async (url, request) => {
    const { hostname, pathname } = new URL(url);
    const call = { method: request.method, path: pathname, body: request.body && JSON.parse(request.body) };
    if (hostname === 'forge.example') {
      forgeCalls.push(call);
      const value = responses.get(pathname);
      if (call.method !== 'GET' || value === undefined) return { ok: false, status: 404 };
      return { ok: true, status: 200, json: async () => (typeof value === 'function' ? value() : value) };
    }
    ohCalls.push(call);
    return {
      ok: true,
      status: call.method === 'POST' ? 201 : 200,
      json: async () =>
        call.method === 'POST'
          ? { id: 'conv-' + ohCalls.length }
          : {
              execution_status: finished ? 'finished' : 'running',
              stats: { usage_to_metrics: { default: { accumulated_cost: 0 } } },
            },
    };
  };
  const dispatcher = createDispatcher(config, jobs, send, { error: (...args) => logs.push(args) }, () => clock);
  return {
    dispatcher,
    jobs,
    file,
    issue,
    dependencies,
    responses,
    logs,
    forgeCalls,
    ohCalls,
    now: () => clock,
    starts: () => ohCalls.filter((call) => call.method === 'POST'),
    complete: async () => {
      finished = true;
      clock += 1000;
      await dispatcher.tick();
      finished = false;
    },
  };
}

test('queues one manual review at the live head, persists the accepted comment, and accepts a fresh comment after completion', async (t) => {
  const s = await setup(t);
  s.issue.labels = [];
  s.jobs.add({
    key,
    label: 'epic:done',
    status: 'done',
    created: s.now() - 2000,
    finished: s.now() - 1000,
    event: { ...comment(), type: 'epic.done', epic: { children: [], head_sha: oldSha } },
  });
  const [first, second] = await Promise.all([1, 2].map((id) => s.dispatcher.onEpicReviewRequest(comment(id))));
  assert.deepEqual([first, second].sort(), ['ignored', 'queued']);
  const accepted = first === 'queued' ? 1 : 2;
  await s.dispatcher.tick();
  const review = s.jobs.list().at(-1);
  assert.equal(review.event.repository.default_branch, 'release/current');
  assert.deepEqual(review.event.epic, { head_sha: headSha, children: [{ number: 11, title: 'Part one' }] });
  assert.equal(s.starts().length, 1);
  assert.equal(s.forgeCalls.filter((call) => call.path === api + '/issues/10/dependencies').length, 2);
  const prompt = s.starts()[0].body.initial_message.content[0].text;
  assert.match(prompt, /release\/current/);
  assert.match(prompt, new RegExp('git checkout --detach ' + headSha));
  assert.match(prompt, /stop.*different commit/i);
  // Close during the review to avoid a gap decision in this scheduling test.
  s.issue.state = 'closed';
  await s.complete();
  assert.equal(review.status, 'done');
  s.issue.state = 'open';
  const reloaded = new JobStore(s.file);
  await reloaded.load();
  assert.ok(reloaded.noted('epic-review-request:' + repo + '#10#' + accepted));
  assert.equal(await s.dispatcher.onEpicReviewRequest(comment(accepted)), 'ignored');
  assert.equal(await s.dispatcher.onEpicReviewRequest(comment(3)), 'queued');
  await s.dispatcher.tick();
  assert.equal(s.starts().length, 2);
});

test('manual and automatic queue paths cannot insert a second active review', async (t) => {
  const s = await setup(t);
  assert.deepEqual(
    (
      await Promise.all([
        s.dispatcher.startEpicReview(comment(), s.issue),
        s.dispatcher.startEpicReview(comment(), s.issue),
      ])
    ).sort(),
    [false, true],
  );
  assert.equal(await s.dispatcher.onEpicReviewRequest(comment()), 'ignored');
  assert.equal(s.jobs.list().length, 1);
  assert.equal(s.jobs.list()[0].event.epic.head_sha, undefined);
});

for (const [name, change, extra] of [
  [
    'not the human',
    (s, e) => {
      e.comment.login = 'marcel-bot';
    },
  ],
  ['no human configured', () => {}, { HUMAN_LOGIN: '' }],
  [
    'pull request event',
    (s, e) => {
      e.pull_request = { number: 10 };
    },
  ],
  [
    'live issue is a pull request',
    (s) => {
      s.issue.pull_request = {};
    },
  ],
  ['missing review route', () => {}, { LABEL_ROUTES: JSON.stringify({ 'ai:plan': routes['ai:plan'] }) }],
  [
    'not a live epic despite webhook label',
    (s, e) => {
      s.issue.labels = [];
      e.issue.labels = ['ai:plan'];
    },
  ],
  [
    'closed issue',
    (s) => {
      s.issue.state = 'closed';
    },
  ],
  [
    'default hold',
    (s) => {
      s.issue.labels.push({ name: 'ai:hold' });
    },
  ],
  [
    'default block',
    (s) => {
      s.issue.labels.push({ name: 'ai:blocked' });
    },
  ],
  [
    'custom hold',
    (s) => {
      s.issue.labels.push({ name: 'ops:hold' });
    },
    { HOLD_LABEL: 'ops:hold' },
  ],
  [
    'custom block',
    (s) => {
      s.issue.labels.push({ name: 'ops:blocked' });
    },
    { BLOCKED_LABEL: 'ops:blocked' },
  ],
  [
    'open dependency',
    (s) => {
      s.dependencies[0].state = 'open';
    },
  ],
  [
    'missing branch tip',
    (s) => {
      s.responses.delete(api + '/branches/release%2Fcurrent');
    },
  ],
  [
    'malformed branch tip',
    (s) => {
      s.responses.set(api + '/branches/release%2Fcurrent', { commit: { id: 'not-a-sha' } });
    },
  ],
  [
    'malformed default branch',
    (s) => {
      s.responses.set(api, { default_branch: '' });
    },
  ],
  [
    'non-string default branch',
    (s) => {
      s.responses.set(api, { default_branch: ['release/current'] });
    },
  ],
  [
    'malformed issue',
    (s) => {
      s.issue.labels = null;
    },
  ],
  [
    'malformed dependency',
    (s) => {
      delete s.dependencies[0].state;
    },
  ],
  [
    'dependency read fails',
    (s) => {
      s.responses.delete(api + '/issues/10/dependencies');
    },
  ],
]) {
  test('ignores ' + name, async (t) => {
    const s = await setup(t, extra);
    const event = comment();
    change(s, event);
    assert.equal(await s.dispatcher.onEpicReviewRequest(event), 'ignored');
    assertNoWrites(s);
    await assert.rejects(readFile(s.file), { code: 'ENOENT' });
    if (/^(malformed|missing branch)|read fails/.test(name)) assert.ok(s.logs.length);
  });
}

function assertNoWrites(s) {
  assert.equal(s.jobs.list().length, 0);
  assert.equal(s.jobs.noted('epic-review-request:' + repo + '#10#1'), false);
  assert.equal(s.jobs.epicSweeps.size, 0);
  assert.equal(s.jobs.epicGaps.size, 0);
  assert.ok(s.forgeCalls.every((call) => call.method === 'GET'));
  assert.equal(s.ohCalls.length, 0);
}

test('eligible repository dry run accepts empty dependencies without ledger or upstream writes', async (t) => {
  const s = await setup(t, { DRY_RUN: '1', DRY_RUN_REPOS: repo });
  s.dependencies.length = 0;
  assert.equal(await s.dispatcher.onEpicReviewRequest(comment()), 'dry_run');
  assertNoWrites(s);
  await assert.rejects(readFile(s.file), { code: 'ENOENT' });
});

test('manual completion records its pinned SHA when the default branch advances', async (t) => {
  const s = await setup(t);
  assert.equal(await s.dispatcher.onEpicReviewRequest(comment()), 'queued');
  await s.dispatcher.tick();
  s.responses.set(api + '/branches/release%2Fcurrent', { commit: { id: oldSha } });
  await s.complete();
  assert.equal(s.jobs.epicGaps.get(repo + '#10').sha, headSha);
  assert.notEqual(s.jobs.epicGaps.get(repo + '#10').sha, oldSha);
});

test('manual review leaving the epic open does not reset its spent gap budget', async (t) => {
  const s = await setup(t);
  s.jobs.epicGaps.set(repo + '#10', {
    repository: repo,
    issue: 10,
    sha: oldSha,
    at: s.now(),
    replans: 1,
    human: false,
    reason: 'old',
    not_met: ['one', 'two'],
  });
  assert.equal(await s.dispatcher.onEpicReviewRequest(comment()), 'queued');
  await s.dispatcher.tick();
  await s.complete();
  assert.equal(s.jobs.list().at(-1).status, 'done');
  assert.equal(s.jobs.epicGaps.get(repo + '#10').sha, headSha);
  assert.equal(s.jobs.epicGaps.get(repo + '#10').replans, 1);
  assert.equal(s.jobs.epicGaps.get(repo + '#10').human, true);
  assert.ok(!s.forgeCalls.some((call) => call.method === 'DELETE' && call.path.includes('/labels/')));
  assert.ok(!s.forgeCalls.some((call) => call.method === 'POST' && call.body?.body?.includes('This is replan')));
  assert.equal(s.starts().length, 1);
});
