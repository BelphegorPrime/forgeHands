// @ts-nocheck -- shares the direct dispatch fixtures.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { metrics } from '#src/metrics.js';
import { JobStore } from '#src/store/jobs.js';
import {
  API,
  CHANGES,
  ctx,
  ESCALATE,
  env,
  event,
  fakeApi,
  fakeForgejo,
  PLANNER,
  prEvent,
  starts,
  WORKER,
} from './helpers/direct.ts';

const DEFAULT = 'fixture-default-token';
const ROUTE = 'fixture-route-token';
const FALLBACK = 'fixture-fallback-token';
const routes = {
  'ai:plan': { profile: PLANNER, tier: 'strong' },
  'ai:ready': { profile: WORKER, tier: 'cheap', fallback_to: 'ai:backup', escalate_to: 'ai:backup' },
  'ai:backup': { profile: ESCALATE, tier: 'strong' },
  'ai:changes': { profile: CHANGES, tier: 'cheap', on: 'pull_request' },
};

function setup({ custom = {}, extra = {}, identity = () => undefined } = {}) {
  const identities = [];
  const log = [];
  const config = loadConfig(
    env({
      LABEL_ROUTES: JSON.stringify({ ...routes, ...custom }),
      FORGE_URL: 'https://forge.example',
      FORGE_TOKEN: DEFAULT,
      ROUTE_TOKEN: ROUTE,
      BACKUP_TOKEN: FALLBACK,
      AGENT_SECRETS: 'FORGE_TOKEN,ROUTE_TOKEN,BACKUP_TOKEN',
      ...extra,
    }),
  );
  const jobs = new JobStore(join(ctx.dir, 'scope-launch.json'));
  const api = fakeApi();
  const forge = fakeForgejo({
    ['GET ' + API + '/issues/1/dependencies']: [],
    ['GET ' + API + '/pulls/34']: {
      state: 'open',
      merged: false,
      head: { sha: 'a'.repeat(40) },
      base: { ref: 'main' },
    },
  });
  const dispatcher = createDispatcher(
    config,
    jobs,
    async (url, request) => {
      if (!String(url).startsWith('https://forge.example/')) return api(url, request);
      if (String(url).endsWith('/api/v1/user') || String(url).endsWith('/api/v4/user')) {
        // Forgejo names the login `login`, GitLab names it `username`; GitLab sends the token as `private-token`.
        const headers = new Headers(request.headers);
        const token = headers.get('authorization')?.split(/\s+/).at(-1) ?? headers.get('private-token');
        identities.push(token);
        const login = identity(token);
        if (login === undefined) return Response.json({}, { status: 503 });
        return Response.json(String(url).endsWith('/api/v4/user') ? { username: login } : { login });
      }
      return forge.send(url, request);
    },
    { error: (...args) => log.push(args.join(' ')) },
    () => ctx.clock,
  );
  const add = (e = event('ai:ready')) =>
    jobs.add({
      key: 'owner/hello#' + e.issue.number + ':' + e.label,
      event: e,
      label: e.label,
      status: 'queued',
      created: ctx.clock,
    });
  return { dispatcher, jobs, add, identities, log };
}

test('tick persists only the normalized identity for the actual worker token, even on a fallback profile', async () => {
  const { dispatcher, jobs, add, identities } = setup({
    identity: (token) => (token === ROUTE ? '  Work.er-1  ' : undefined),
  });
  // Only reviews may configure route tokens today; pin the existing scheduler mapping defensively.
  dispatcher.config.routes.get('ai:ready').forgejoTokenSecret = 'ROUTE_TOKEN';
  dispatcher.config.routes.get('ai:backup').forgejoTokenSecret = 'BACKUP_TOKEN';
  dispatcher.scheduler.cooldowns.set('cheap', ctx.clock + 100_000);
  const job = add();
  await dispatcher.tick();
  assert.equal(job.status, 'running');
  assert.equal(starts().length, 1);
  assert.equal(starts()[0].body.agent_profile_id, ESCALATE);
  assert.ok(starts()[0].body.secrets.FORGEJO_TOKEN.value === ROUTE);
  assert.ok(identities.length === 1 && identities[0] === ROUTE);
  assert.deepEqual(job.scope_launch, { login: 'work.er-1' });
  const disk = await readFile(jobs.file, 'utf8');
  assert.ok(![DEFAULT, ROUTE, FALLBACK].some((token) => disk.includes(token)));
  const loaded = new JobStore(jobs.file);
  await loaded.load();
  assert.deepEqual(loaded.jobs.get(job.id).scope_launch, job.scope_launch);
});

test('an escalated issue uses its unchanged launched token, not the escalation route token', async () => {
  const { dispatcher, add, identities } = setup({
    identity: (token) => (token === DEFAULT ? 'default-worker' : 'different-worker'),
  });
  dispatcher.config.routes.get('ai:backup').forgejoTokenSecret = 'BACKUP_TOKEN';
  const job = add();
  job.escalated = true;
  await dispatcher.startJob(job, ctx.clock);
  assert.equal(starts().length, 1);
  assert.equal(starts()[0].body.agent_profile_id, ESCALATE);
  assert.ok(starts()[0].body.secrets.FORGEJO_TOKEN.value === DEFAULT);
  assert.ok(identities.length === 1 && identities[0] === DEFAULT);
  assert.deepEqual(job.scope_launch, { login: 'default-worker' });
});

test('direct PR follow-up uses the default launched token and reads the identity again on replacement', async () => {
  let login = 'first';
  const { dispatcher, add, identities } = setup({ identity: (token) => (token === DEFAULT ? login : undefined) });
  const job = add(prEvent());
  await dispatcher.startJob(job, ctx.clock);
  assert.equal(job.status, 'running');
  assert.deepEqual(job.scope_launch, { login: 'first' });
  assert.equal(job.round_start_head, 'a'.repeat(40));
  assert.ok(starts()[0].body.secrets.FORGEJO_TOKEN.value === DEFAULT);
  login = 'second';
  job.status = 'queued';
  await dispatcher.startJob(job, ++ctx.clock);
  assert.deepEqual(job.scope_launch, { login: 'second' });
  assert.ok(identities.length === 2 && identities.every((token) => token === DEFAULT));
});

test('a default token claimed by a different route is neither injected nor used as a fallback identity', async () => {
  const { dispatcher, add, identities } = setup({ identity: () => 'must-not-be-used' });
  // Public configuration forbids a route claiming this alias; exercise Scheduler's defensive exclusion directly.
  dispatcher.config.routes.get('ai:backup').forgejoTokenSecret = 'FORGEJO_TOKEN';
  const job = add();
  await dispatcher.startJob(job, ctx.clock);
  assert.equal(job.status, 'running');
  assert.equal(starts()[0].body.secrets.FORGEJO_TOKEN, undefined);
  assert.equal(identities.length, 0);
  assert.equal(job.scope_launch, undefined);
});

test('an unsuccessful start or failed identity refresh cannot keep stale evidence', async () => {
  let identity = 'first';
  const { dispatcher, add, identities, log } = setup({ identity: () => identity });
  const job = add();
  await dispatcher.startJob(job, ctx.clock);
  assert.deepEqual(job.scope_launch, { login: 'first' });
  job.status = 'queued';
  ctx.failStarts = true;
  await dispatcher.startJob(job, ++ctx.clock);
  assert.equal(job.scope_launch, undefined);
  assert.equal(identities.length, 1);

  ctx.failStarts = false;
  identity = undefined;
  job.status = 'queued';
  job.scope_launch = { login: 'old' };
  await dispatcher.startJob(job, ++ctx.clock);
  assert.equal(job.status, 'running');
  assert.equal(job.scope_launch, undefined);
  assert.equal(identities.length, 2);
  assert.ok(![DEFAULT, ROUTE, FALLBACK].some((token) => log.some((line) => line.includes(token))));
});

for (const [label, makeEvent, extra, status] of [
  ['planner', () => event('ai:plan'), {}, 'running'],
  ['reviewer', () => ({ ...prEvent(), label: 'ci:success' }), {}, 'running'],
  ['bot PR', () => prEvent([], { bot: true }), {}, 'running'],
  ['dry run', () => event('ai:ready'), { DRY_RUN: '1' }, 'dry'],
]) {
  test(label + ' does not capture handback identity', async () => {
    const custom = label === 'reviewer' ? { 'ci:success': { profile: CHANGES, tier: 'cheap', on: 'ci_success' } } : {};
    const { dispatcher, add, identities } = setup({ extra, custom, identity: () => 'not-a-worker' });
    const job = add(makeEvent());
    job.scope_launch = { login: 'old' };
    await dispatcher.startJob(job, ctx.clock);
    assert.equal(job.status, status);
    assert.equal(starts().length, status === 'dry' ? 0 : 1);
    assert.equal(identities.length, 0);
    assert.equal(job.scope_launch, undefined);
  });
}

const BASE = 'c'.repeat(40);
const PUSHED = 'd'.repeat(40);
const sameRepoPull = (number = 34, head = BASE, repo = 'owner/hello') => ({
  number,
  state: 'open',
  merged: false,
  updated_at: '2026-01-01T00:00:00Z',
  base: { ref: 'main' },
  head: { ref: 'ai/issue-1', sha: head, repo: { full_name: repo } },
});

function evidenceSetup({ forge: kind = 'forgejo' } = {}) {
  const subject = setup({ identity: () => 'worker', extra: kind === 'gitlab' ? { FORGE: 'gitlab' } : {} });
  if (kind === 'gitlab') subject.dispatcher.forge.agentLogin = async () => 'worker';
  const state = {
    tip: BASE,
    pulls: [sameRepoPull()],
    issue: { number: 1, state: 'open' },
    pages: [],
    seenStarts: [],
  };
  const forge = subject.dispatcher.forge;
  forge.branchTip = async () => {
    state.seenStarts.push(starts().length);
    if (state.tip instanceof Error) throw state.tip;
    return state.tip;
  };
  forge.listPulls = async (_, { state: status, page }) => {
    assert.equal(status, 'all');
    state.pages.push(page);
    return page === undefined || page === 1 ? state.pulls : [];
  };
  forge.getIssue = async () => state.issue;
  forge.getPull = async (_, number) => state.pulls.find((pull) => pull.number === number);
  const discussion = (job) => subject.dispatcher.deliveryCheck.scopeDiscussion(job);
  return { ...subject, state, discussion };
}

test('captures issue branch and PR heads before starting OpenHands; discussion timestamps do not count as a push', async () => {
  const { dispatcher, add, state, discussion } = evidenceSetup();
  const job = add();
  await dispatcher.startJob(job, ctx.clock);
  assert.deepEqual(state.seenStarts, [0]);
  assert.deepEqual(state.pages, [1, 2]);
  assert.deepEqual(job.scope_launch, {
    login: 'worker',
    issue_baseline: { branchTip: BASE, pull: { pullNumber: 34, head: BASE } },
  });
  state.pulls[0].updated_at = '2026-12-01T00:00:00Z';
  assert.equal((await discussion(job))?.pull?.number, 34);
  state.pulls[0].head.sha = PUSHED;
  assert.equal(await discussion(job), null);
  assert.equal(job.status, 'running');
});

test('excludes a proven fork and rejects new PR or branch-only delivery', async () => {
  const { dispatcher, add, state, discussion } = evidenceSetup();
  state.pulls = [sameRepoPull(12, BASE, 'someone/fork')];
  state.tip = new Error('GET /branches/ai%2Fissue-1 -> HTTP 404');
  const job = add();
  await dispatcher.startJob(job, ctx.clock);
  assert.deepEqual(job.scope_launch.issue_baseline, { branchTip: null, pull: null });
  assert.deepEqual(await discussion(job), { issue: state.issue, pull: null });
  state.pulls.push(sameRepoPull());
  assert.equal(await discussion(job), null);
  state.pulls.pop();
  state.tip = PUSHED;
  assert.equal(await discussion(job), null);
});

test('incomplete reads and ambiguous PRs do not keep an older launch baseline', async () => {
  const { dispatcher, add, state, discussion } = evidenceSetup();
  const job = add();
  await dispatcher.startJob(job, ctx.clock);
  assert.ok(job.scope_launch.issue_baseline);
  state.pulls.push(sameRepoPull(35));
  job.status = 'queued';
  await dispatcher.startJob(job, ++ctx.clock);
  assert.deepEqual(job.scope_launch, { login: 'worker' });
  assert.equal(await discussion(job), null);

  state.pulls.pop();
  state.tip = new Error('network read failed');
  job.status = 'queued';
  await dispatcher.startJob(job, ++ctx.clock);
  assert.equal(await discussion(job), null);
  assert.equal(job.status, 'running');
});

test('captureScopeEvidence resolves undefined and leaves the launch untouched until attach', async () => {
  const { dispatcher, add } = evidenceSetup();
  const job = add();
  assert.equal(await dispatcher.deliveryCheck.captureScopeEvidence(job), undefined);
  assert.equal(job.scope_launch, undefined);
  dispatcher.deliveryCheck.discardScopeEvidence(job);
});

test('a successful start stores the new baseline on the launch', async () => {
  const { dispatcher, add, state } = evidenceSetup();
  const job = add();
  await dispatcher.startJob(job, ctx.clock);
  assert.equal(job.status, 'running');
  assert.deepEqual(job.scope_launch, {
    login: 'worker',
    issue_baseline: { branchTip: BASE, pull: { pullNumber: 34, head: BASE } },
  });
  assert.deepEqual(state.seenStarts, [0]);
});

test('a failed start drops the captured baseline so a later launch reads fresh evidence', async () => {
  const { dispatcher, add, state } = evidenceSetup();
  const job = add();
  ctx.failStarts = true;
  try {
    await dispatcher.startJob(job, ctx.clock);
  } finally {
    ctx.failStarts = false;
  }
  assert.equal(job.scope_launch, undefined);
  assert.equal(state.seenStarts.length, 1);

  state.tip = PUSHED;
  job.status = 'queued';
  await dispatcher.startJob(job, ++ctx.clock);
  assert.deepEqual(job.scope_launch, {
    login: 'worker',
    issue_baseline: { branchTip: PUSHED, pull: { pullNumber: 34, head: BASE } },
  });
  assert.equal(state.seenStarts.length, 2);
});

test('a thrown start discards the captured baseline and the next launch reads it again', async () => {
  const { dispatcher, add, state } = evidenceSetup();
  const job = add();
  const original = dispatcher.scheduler.startJob.bind(dispatcher.scheduler);
  dispatcher.scheduler.startJob = async () => {
    throw new Error('start exploded');
  };
  await assert.rejects(dispatcher.startJob(job, ctx.clock), /start exploded/);
  assert.equal(job.scope_launch, undefined);

  state.tip = PUSHED;
  dispatcher.scheduler.startJob = original;
  job.status = 'queued';
  await dispatcher.startJob(job, ++ctx.clock);
  assert.equal(job.scope_launch.issue_baseline.branchTip, PUSHED);
  assert.equal(state.seenStarts.length, 2);
});

test('a retry attempt replaces the baseline of the previous attempt', async () => {
  const { dispatcher, add, state } = evidenceSetup();
  const job = add();
  await dispatcher.startJob(job, ctx.clock);
  assert.equal(job.scope_launch.issue_baseline.branchTip, BASE);

  state.tip = PUSHED;
  job.status = 'queued';
  await dispatcher.startJob(job, ++ctx.clock);
  assert.equal(job.scope_launch.issue_baseline.branchTip, PUSHED);
  assert.equal(state.seenStarts.length, 2);
});

test('a follow-up uses its launch head and only the linked open PR from the same repo', async () => {
  const { dispatcher, add, state, discussion } = evidenceSetup();
  const job = add(prEvent());
  state.issue.number = job.event.issue.number;
  state.pulls[0].head.ref = 'ai/issue-' + job.event.issue.number;
  await dispatcher.startJob(job, ctx.clock);
  assert.equal(job.round_start_head, BASE);
  assert.deepEqual(state.seenStarts, []);
  assert.equal((await discussion(job))?.pull?.number, 34);
  state.pulls[0].head.repo.full_name = 'someone/fork';
  assert.equal(await discussion(job), null);
  state.pulls[0].head.repo.full_name = 'owner/hello';
  state.pulls[0].head.sha = PUSHED;
  assert.equal(await discussion(job), null);
  state.pulls[0].head.sha = BASE;
  state.issue.state = 'closed';
  assert.equal(await discussion(job), null);
});

const SCOPE_BODY = '## Files\n\n- `src/allowed.ts`\n';
const SCOPE_REPORT = 'Needs files: src/new.ts, src/new.ts — a test-only marker';

async function reportSetup({ followup = false, forge: kind = 'forgejo', number, pullRepo = 'owner/hello' } = {}) {
  const subject = evidenceSetup({ forge: kind });
  const { dispatcher, add, state } = subject;
  const job = add(followup ? prEvent() : event('ai:ready'));
  const ticket = number ?? job.event.issue.number;
  job.event.issue.number = ticket;
  state.issue.number = ticket;
  state.issue.body = SCOPE_BODY;
  if (number !== undefined) {
    if (job.event.pull_request) job.event.pull_request.number = number;
    state.pulls[0].number = number;
  }
  state.pulls[0].head.ref = 'ai/issue-' + ticket;
  state.pulls[0].head.repo.full_name = pullRepo;
  await dispatcher.startJob(job, ctx.clock);
  job.finished = ctx.clock += 120_000;
  job.status = 'done';
  const comment = (over = {}) => ({
    id: 8,
    body: SCOPE_REPORT,
    user: { login: 'Worker' },
    created_at: new Date(job.started + 60_000).toISOString(),
    ...over,
  });
  const targets = [];
  const issuePage = { comments: [comment()], hasMore: false };
  const pullPage = { comments: [], hasMore: false };
  dispatcher.forge.listDiscussionPage = async (repository, subject, subjectKind, limit, page) => {
    targets.push([repository, subject, subjectKind, limit, page]);
    return subjectKind === 'issue' ? issuePage : pullPage;
  };
  dispatcher.forge.listIssueCommentPage = async () =>
    assert.fail('the scope detector must read the discussion as a typed subject');
  return {
    ...subject,
    job,
    comment,
    targets,
    issuePage,
    pullPage,
    detect: () => dispatcher.deliveryCheck.findScopeHandback(job),
  };
}

test('reads only verified discussions, returns normalized paths and does not change delivery', async () => {
  const { job, detect, targets, issuePage, pullPage } = await reportSetup();
  const prior = structuredClone(job);
  pullPage.comments = issuePage.comments;
  assert.deepEqual(await detect(), ['src/new.ts']);
  assert.deepEqual(targets, [
    ['owner/hello', 1, 'issue', 50, 1],
    ['owner/hello', 34, 'pull', 50, 1],
  ]);
  assert.deepEqual(job, prior);
});

test('accepts a follow-up report on the verified PR, not an already declared path', async () => {
  const { state, detect, comment, issuePage, pullPage } = await reportSetup({ followup: true });
  issuePage.comments = [];
  pullPage.comments = [comment()];
  assert.deepEqual(await detect(), ['src/new.ts']);
  state.issue.body = SCOPE_BODY + '\n- `src/new.ts`\n';
  assert.equal(await detect(), null);
  state.issue.body = 'No Files section';
  assert.equal(await detect(), null);
});

test('rejects uncertain authorship, timestamps, duplicates and incomplete reads', async () => {
  const { job, detect, comment, issuePage, pullPage, dispatcher } = await reportSetup();
  for (const over of [
    { user: undefined },
    { user: { login: 'unrelated-worker' } },
    { created_at: 'not-a-date' },
    { created_at: new Date(job.started - 1).toISOString() },
    { created_at: new Date(job.finished + 1).toISOString() },
    { id: undefined },
  ]) {
    issuePage.comments = [comment(over)];
    assert.equal(await detect(), null);
  }
  issuePage.comments = [comment(), comment({ id: 9 })];
  assert.equal(await detect(), null);
  issuePage.comments = [comment()];
  pullPage.comments = [comment({ body: 'Needs files: src/other.ts — a conflict' })];
  assert.equal(await detect(), null);
  pullPage.comments = [];
  pullPage.hasMore = true;
  assert.equal(await detect(), null);
  dispatcher.forge.listDiscussionPage = async () => {
    throw new Error('incomplete read');
  };
  assert.equal(await detect(), null);
});

test('GitLab keeps equal issue and merge request note ids in separate namespaces', async () => {
  const { detect, comment, issuePage, pullPage, targets } = await reportSetup({
    followup: true,
    forge: 'gitlab',
    number: 7,
  });
  issuePage.comments = [comment({ body: 'an unrelated note carrying the same note id' })];
  pullPage.comments = [comment()];
  assert.deepEqual(await detect(), ['src/new.ts']);
  assert.deepEqual(targets, [
    ['owner/hello', 7, 'issue', 50, 1],
    ['owner/hello', 7, 'pull', 50, 1],
  ]);
});

test('a shared discussion namespace counts an identical issue and pull comment once', async () => {
  const { detect, comment, issuePage, pullPage } = await reportSetup({ followup: true, forge: 'forgejo' });
  issuePage.comments = [comment()];
  pullPage.comments = [comment()];
  assert.deepEqual(await detect(), ['src/new.ts']);
});

test('a forge without the typed discussion read is inconclusive', async () => {
  const { detect, dispatcher } = await reportSetup();
  dispatcher.forge.listDiscussionPage = undefined;
  assert.equal(await detect(), null);
});

test('a GitLab merge request from a fork is not accepted as the same repository', async () => {
  const { detect, state } = await reportSetup({ forge: 'gitlab', number: 7, pullRepo: 'fork:9' });
  assert.equal(state.pulls[0].head.repo.full_name, 'fork:9');
  assert.equal(await detect(), null);
});

test('distinguishes overlapping attributed workers and rejects unknown historical attempts', async () => {
  const { job, jobs, add, detect } = await reportSetup();
  const other = add();
  other.started = job.started;
  other.conversation_id = 'overlap';
  other.scope_launch = { login: 'other-worker' };
  assert.deepEqual(await detect(), ['src/new.ts']);
  other.scope_launch.login = 'worker';
  assert.equal(await detect(), null);
  delete other.scope_launch;
  assert.equal(await detect(), null);
  jobs.remove(other.id);
  const own = jobs.listAttempts(ctx.clock).find(({ conversationId }) => conversationId === job.conversation_id);
  assert.ok(own);
  jobs.recordAttempt({ ...own, conversationId: 'old-overlap', finishedAt: job.finished });
  assert.equal(await detect(), null);
});

async function completeReport(subject) {
  const { dispatcher, job } = subject;
  job.status = 'running';
  delete job.finished;
  ctx.states[job.conversation_id] = 'finished';
  await dispatcher.tick();
}

test('an authenticated issue report on an unchanged, recently discussed PR becomes planning with one approval run', async () => {
  const subject = await reportSetup();
  const { dispatcher, job, jobs, state, issuePage, pullPage } = subject;
  dispatcher.config.splitLabel = 'ai:plan';
  state.pulls[0].updated_at = new Date(ctx.clock).toISOString();
  pullPage.comments = issuePage.comments;
  issuePage.comments = [];
  await completeReport(subject);
  assert.equal(job.scopeHandback, true);
  assert.equal(job.status, 'done');
  assert.equal(job.delivery_retry, undefined);
  const loaded = new JobStore(jobs.file);
  await loaded.load();
  // The same pass queues the one scope approval run of the request (see ./scope-routing.ts).
  const [approval] = loaded.list().filter((other) => other.key.includes(':scope-approval:'));
  assert.deepEqual(loaded.scopeRequests.get('owner/hello#1'), {
    jobId: job.id,
    paths: ['src/new.ts'],
    phase: 'planning',
    plannerJobId: approval.id,
  });
});

test('a follow-up scope report does not spend the last round and invalid planner routes notify once', async () => {
  const subject = await reportSetup({ followup: true });
  const { dispatcher, jobs, job, issuePage, pullPage, comment } = subject;
  dispatcher.config.splitLabel = 'ai:changes';
  issuePage.comments = [];
  pullPage.comments = [comment()];
  const notices = [];
  dispatcher.markForHuman = async (...args) => {
    const loaded = new JobStore(jobs.file);
    await loaded.load();
    assert.equal(loaded.scopeRequests.get('owner/hello#' + job.event.issue.number)?.phase, 'blocked');
    notices.push(args);
  };
  dispatcher.checkRoundsAfterRun = () => assert.fail('ordinary round accounting must not run');
  assert.equal(dispatcher.countsAsRound(job), true);
  await completeReport(subject);
  assert.equal(job.scopeHandback, true);
  assert.equal(dispatcher.countsAsRound(job), false);
  assert.equal(job.round_without_commit, undefined);
  assert.equal(notices.length, 1);
  assert.equal(notices[0][2], 'scope_handback');
  assert.doesNotMatch(notices[0][1], /test-only marker/);
  assert.equal(await dispatcher.deliveryCheck.handleScopeHandback(job), true);
  assert.equal(notices.length, 1);
});

// A worker report on an unchanged, recently discussed PR, with a planner route: the first report becomes pending.
async function pendingReport() {
  const subject = await reportSetup();
  const { dispatcher, state, pullPage, issuePage } = subject;
  dispatcher.config.splitLabel = 'ai:plan';
  state.pulls[0].updated_at = new Date(ctx.clock).toISOString();
  pullPage.comments = issuePage.comments;
  issuePage.comments = [];
  return subject;
}

test('a new scope request counts one requested outcome and a repeated poll or replay counts nothing more', async () => {
  metrics.reset();
  const subject = await pendingReport();
  const { dispatcher, job } = subject;
  await completeReport(subject);
  assert.equal(job.scopeHandback, true);
  assert.equal(metrics.counters.get('forgehands_scope_requests_total{outcome="requested"}'), 1);
  assert.equal(metrics.counters.get('forgehands_scope_requests_total{outcome="blocked"}'), undefined);
  // The same job polled again returns at once, and a new job that repeats the same paths is a replay of the stored request.
  assert.equal(await dispatcher.deliveryCheck.handleScopeHandback(job), true);
  const replay = { ...job, id: 'replay', scopeHandback: undefined };
  dispatcher.deliveryCheck.findScopeHandback = async () => ['src/new.ts'];
  assert.equal(await dispatcher.deliveryCheck.handleScopeHandback(replay), true);
  assert.equal(metrics.counters.get('forgehands_scope_requests_total{outcome="requested"}'), 1);
  assert.equal(metrics.counters.get('forgehands_scope_requests_total{outcome="blocked"}'), undefined);
});

test('a second distinct scope request is handed to a human and counts one blocked outcome without spending a round', async () => {
  metrics.reset();
  const subject = await pendingReport();
  const { dispatcher, job, jobs } = subject;
  await completeReport(subject);
  assert.equal(metrics.counters.get('forgehands_scope_requests_total{outcome="requested"}'), 1);
  const notices = [];
  dispatcher.markForHuman = async (...args) => {
    notices.push(args);
  };
  const second = { ...job, id: 'second', scopeHandback: undefined };
  dispatcher.deliveryCheck.findScopeHandback = async () => ['src/other.ts'];
  dispatcher.checkRoundsAfterRun = () => assert.fail('ordinary round accounting must not run');
  assert.equal(await dispatcher.deliveryCheck.handleScopeHandback(second), true);
  assert.equal(second.scopeHandback, true);
  assert.equal(dispatcher.countsAsRound(second), false);
  assert.equal(jobs.scopeRequests.get('owner/hello#1')?.phase, 'blocked');
  assert.equal(notices.length, 1);
  assert.equal(notices[0][2], 'scope_handback');
  assert.equal(metrics.counters.get('forgehands_scope_requests_total{outcome="requested"}'), 1);
  assert.equal(metrics.counters.get('forgehands_scope_requests_total{outcome="blocked"}'), 1);
  // A third poll of the blocked request, with another distinct path, changes no phase and counts nothing.
  const third = { ...job, id: 'third', scopeHandback: undefined };
  dispatcher.deliveryCheck.findScopeHandback = async () => ['src/third.ts'];
  assert.equal(await dispatcher.deliveryCheck.handleScopeHandback(third), true);
  assert.equal(notices.length, 1);
  assert.equal(metrics.counters.get('forgehands_scope_requests_total{outcome="blocked"}'), 1);
});

test('a scope request of the worker an approval restarted is handed to a human, not a first request again', async () => {
  metrics.reset();
  const subject = await pendingReport();
  const { dispatcher, job, jobs } = subject;
  await completeReport(subject);
  metrics.reset();
  const key = 'owner/hello#1';
  // The approval extended the ticket and queued the replacement; its own later request is blocked as a second one,
  // with different paths, the same paths again, and after a ledger reload.
  jobs.scopeRequests.set(key, { ...jobs.scopeRequests.get(key), phase: 'extended', restartJobId: 'restart-run' });
  const restarted = { ...job, id: 'restart-run', scopeHandback: undefined };
  dispatcher.deliveryCheck.findScopeHandback = async () => ['src/after.ts'];
  const notices = [];
  dispatcher.markForHuman = async (...args) => {
    notices.push(args);
  };
  dispatcher.checkRoundsAfterRun = () => assert.fail('ordinary round accounting must not run');
  // The blocked request spends no round and queues no approval run.
  assert.equal(await dispatcher.deliveryCheck.handleScopeHandback(restarted), true);
  assert.equal(restarted.scopeHandback, true);
  assert.equal(dispatcher.countsAsRound(restarted), false);
  // The record keeps the history: the phase is 'blocked' and the job id is the restarted one, but the paths are still the original ones.
  const record = jobs.scopeRequests.get(key);
  assert.equal(record.jobId, 'restart-run');
  assert.deepEqual(record.paths, ['src/new.ts']); // the new paths are not stored, the history is kept
  assert.equal(record.phase, 'blocked');
  assert.equal(record.restartJobId, 'restart-run');
  // The same paths again must not be swallowed as a replay; it is still a second request and is blocked once.
  dispatcher.deliveryCheck.findScopeHandback = async () => ['src/new.ts'];
  assert.equal(await dispatcher.deliveryCheck.handleScopeHandback(restarted), true);
  assert.equal(notices.length, 1);
  // After a ledger reload, the blocked record is still there and no second notice is sent.
  const loaded = new JobStore(jobs.file);
  await loaded.load();
  jobs.scopeRequests = loaded.scopeRequests;
  const reloaded = { ...job, id: 'restart-run', scopeHandback: undefined };
  dispatcher.deliveryCheck.findScopeHandback = async () => ['src/new.ts'];
  assert.equal(await dispatcher.deliveryCheck.handleScopeHandback(reloaded), true);
  assert.equal(notices.length, 1);
  // No approval job is queued and the ticket body is not written again.
  const approvals = loaded.list().filter((other) => other.key.includes(':scope-approval:'));
  assert.equal(approvals.length, 1, 'only the original approval job exists');
  assert.equal(metrics.counters.get('forgehands_scope_requests_total{outcome="requested"}'), undefined);
  assert.equal(metrics.counters.get('forgehands_scope_requests_total{outcome="blocked"}'), 1);
});

test('a scope request with no planner route is blocked at once and counts only a blocked outcome', async () => {
  metrics.reset();
  const subject = await reportSetup();
  const { dispatcher, job, jobs } = subject;
  dispatcher.config.splitLabel = undefined;
  const notices = [];
  dispatcher.markForHuman = async (...args) => {
    notices.push(args);
  };
  assert.equal(await dispatcher.deliveryCheck.handleScopeHandback(job), true);
  assert.equal(jobs.scopeRequests.get('owner/hello#1')?.phase, 'blocked');
  assert.equal(notices.length, 1);
  assert.equal(metrics.counters.get('forgehands_scope_requests_total{outcome="blocked"}'), 1);
  assert.equal(metrics.counters.get('forgehands_scope_requests_total{outcome="requested"}'), undefined);
});

test('a scope request that the ledger cannot persist counts no outcome', async () => {
  metrics.reset();
  const subject = await pendingReport();
  const { dispatcher, job, jobs } = subject;
  jobs.persist = async () => {
    throw new Error('disk full');
  };
  assert.equal(await dispatcher.deliveryCheck.handleScopeHandback(job), true);
  assert.equal(
    [...metrics.counters.keys()].filter((key) => key.startsWith('forgehands_scope_requests_total')).length,
    0,
  );
});

test('after ledger reload reordered paths are a replay and a distinct report blocks only once', async () => {
  const subject = await reportSetup();
  const { dispatcher, job, jobs, issuePage, comment } = subject;
  dispatcher.config.splitLabel = 'ai:plan';
  issuePage.comments = [comment({ body: 'Needs files: src/new.ts, src/other.ts — first report' })];
  assert.equal(await dispatcher.deliveryCheck.handleScopeHandback(job), true);
  const loaded = new JobStore(jobs.file);
  await loaded.load();
  jobs.scopeRequests = loaded.scopeRequests;
  const first = jobs.scopeRequests.get('owner/hello#1');
  const notices = [];
  dispatcher.markForHuman = async (...args) => {
    notices.push(args);
  };
  // Exercise replay/second-report accounting independently of the already tested attribution.
  for (const [index, paths, expected] of [
    [1, ['src/other.ts', 'src/new.ts'], 'pending'],
    [2, ['src/third.ts'], 'blocked'],
    [3, ['src/fourth.ts'], 'blocked'],
  ]) {
    const next = { ...job, id: 'later-' + index, scopeHandback: undefined };
    dispatcher.deliveryCheck.findScopeHandback = async () => paths;
    assert.equal(await dispatcher.deliveryCheck.handleScopeHandback(next), true);
    assert.equal(next.scopeHandback, true);
    const record = jobs.scopeRequests.get('owner/hello#1');
    assert.equal(record.phase, expected);
    // For blocked requests, jobId is updated to the current job, but only if it's different from the one already there
    if (expected === 'blocked') {
      // The first blocked request updates jobId; subsequent blocked requests keep the same jobId
      if (index === 2) {
        assert.equal(record.jobId, next.id);
      } else {
        // index 3: jobId remains as set by index 2
        assert.equal(record.jobId, 'later-2');
      }
    } else {
      assert.equal(record.jobId, first.jobId);
    }
  }
  assert.equal(notices.length, 1);
});

test('an advanced PR head wins over a scope report at issue and follow-up completion', async () => {
  for (const followup of [false, true]) {
    const subject = await reportSetup({ followup });
    const { dispatcher, jobs, job, state } = subject;
    dispatcher.config.splitLabel = 'ai:plan';
    state.pulls[0].updated_at = new Date(ctx.clock).toISOString();
    state.pulls[0].head.sha = PUSHED;
    state.tip = PUSHED;
    await completeReport(subject);
    assert.equal(job.scopeHandback, undefined);
    assert.equal(jobs.scopeRequests.size, 0);
  }
});

test('without a planner a verified issue report goes to the operator rather than retrying', async () => {
  const subject = await reportSetup();
  const { dispatcher, job, jobs } = subject;
  dispatcher.config.splitLabel = null;
  let notified = 0;
  dispatcher.markForHuman = async (_, __, reason) => {
    assert.equal(reason, 'scope_handback');
    notified++;
  };
  await completeReport(subject);
  assert.equal(job.scopeHandback, true);
  assert.equal(job.delivery_retry, undefined);
  assert.equal(jobs.scopeRequests.get('owner/hello#1')?.phase, 'blocked');
  assert.equal(notified, 1);
});

test('a confirmed clone report wins over scope recording at worker completion', async () => {
  const subject = await reportSetup();
  const { dispatcher, job, jobs, issuePage, comment } = subject;
  dispatcher.config.splitLabel = 'ai:plan';
  dispatcher.forge.agentLogin = async () => 'worker';
  const failure = comment({
    id: 9,
    body: 'git clone https://forge.example/owner/hello.git failed: fatal: transport error',
  });
  dispatcher.forge.listComments = async (_, number) =>
    number === job.event.issue.number ? [...issuePage.comments, failure] : [];
  await completeReport(subject);
  assert.equal(job.status, 'queued');
  assert.equal(job.scopeHandback, undefined);
  assert.equal(jobs.scopeRequests.size, 0);
  assert.equal(job.delivery_retry, undefined);
});
