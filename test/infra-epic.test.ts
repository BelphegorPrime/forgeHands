// @ts-nocheck -- replay fixture follows the neighbouring epic tests' loose fixtures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EpicGaps } from '../src/agent/epic-gaps.ts';
import { RunWatcher } from '../src/agent/run-watcher.ts';

const make = (job) => {
  const event = { repository: { full_name: 'owner/repo' }, issue: { number: 9 } };
  const jobs = { epicGaps: new Map(), list: () => [job], updateAttempt: () => {}, persist: async () => {} };
  const calls = [];
  const issue = { state: 'open' };
  const gaps = new EpicGaps(
    { forgeAccess: true, routes: new Map(), epicGapReplan: 1 },
    jobs,
    {
      getIssue: async () => {
        calls.push('issue');
        return issue;
      },
      branchTip: async () => {
        calls.push('branch');
        return 'head';
      },
      listComments: async () => {
        calls.push('comments');
        return job.comments || [];
      },
      agentLogin: async () => 'agent',
    },
    { error() {} },
    () => Date.now(),
    {
      hand: async (...args) => calls.push(['hand', ...args]),
      created: () => [],
      isPlanner: () => false,
      startReview: async () => false,
    },
  );
  job.event = event;
  return { gaps, jobs, calls, event, issue };
};

const watcherFor = (t, job, { exhausted = false, cloneFailure = true } = {}) => {
  const now = Date.now();
  const comment = {
    created_at: new Date(now - 500).toISOString(),
    user: { login: 'agent' },
    body: 'git clone failed: repository not found',
  };
  const finding = { ...comment, user: { login: 'reviewer' }, body: 'Not met: criterion' };
  job.comments = cloneFailure ? [comment, finding] : [finding];
  const host = {
    api: async (method, path) =>
      path.includes('/events/search')
        ? { ok: true, json: async () => ({ items: [] }) }
        : { ok: true, json: async () => ({ execution_status: cloneFailure ? 'error' : 'finished' }) },
    config: {
      forgeAccess: true,
      routes: new Map([['epic_done', { kind: 'epic_done' }]]),
      allowedRepos: new Set(),
      epicGapStallMinutes: 1,
    },
    forge: t.gaps.forge,
    logger: { error() {} },
    now: () => now,
    jobs: t.jobs,
    markForHuman: async (...args) => t.calls.push(['human', ...args]),
    settleCloneTrial: async () => {},
    providerBreaker: { settle: async () => {} },
    branchRefresher: { checkBranchAfterRun: async () => {} },
    waitKeeper: { releaseFileWaits: async () => {} },
    deliveryCheck: { cloneHandback: async () => false, runsTrial: () => false },
    epicGaps: t.gaps,
    reportCloneFailure: async () => {},
    tierOf: () => 'default',
    route: () => ({ tier: 'default' }),
  };
  if (exhausted) job.infra_retry = 3;
  return new RunWatcher(host);
};
test('watcher requeues clone-failed running epic review without assessing Not met', async () => {
  const job = {
    key: 'owner/repo#9',
    label: 'epic_done',
    status: 'running',
    started: Date.now() - 2000,
    conversation_id: 'conv',
    created: 1,
    event: { repository: { full_name: 'owner/repo' }, issue: { number: 9 } },
  };
  const t = make(job);
  const watcher = watcherFor(t, job);
  await watcher.poll(job, Date.now());
  assert.equal(job.status, 'queued');
  assert.equal(job.infra_kind, 'clone');
  const callsBeforeGapReview = [...t.calls];
  assert.equal(await t.gaps.review(job), 'not_checkable');
  assert.deepEqual(t.calls, callsBeforeGapReview, 'gap review makes no forge calls or handovers');
  assert.equal(t.issue.state, 'open');
  assert.equal(t.jobs.epicGaps.size, 0);
  assert.equal(
    t.calls.some((call) => Array.isArray(call) && ['hand', 'human'].includes(call[0])),
    false,
  );
});
test('watcher exhaustion hands epic to human once and sweep does not duplicate it', async () => {
  const job = {
    key: 'owner/repo#9',
    label: 'epic_done',
    status: 'running',
    started: Date.now() - 2000,
    conversation_id: 'conv',
    created: 2,
    infra_retry: 3,
    event: { repository: { full_name: 'owner/repo' }, issue: { number: 9 } },
  };
  const t = make(job);
  t.gaps.config.routes.set('epic_done', { kind: 'epic_done' });
  t.gaps.config.epicGapStallMinutes = 1;
  t.gaps.nextSweep = 0;
  const record = { repository: 'owner/repo', issue: 9, at: 1, rereview_at: 1, rereview: true, replans: 1 };
  t.jobs.epicGaps.set('owner/repo#9', record);
  await watcherFor(t, job, { exhausted: true }).poll(job, Date.now());
  assert.equal(job.status, 'failed');
  assert.equal(t.calls.filter((call) => Array.isArray(call) && call[0] === 'human').length, 1);
  const handover = t.calls.find((call) => Array.isArray(call) && call[0] === 'human');
  assert.equal(handover[3], 'infrastructure');
  assert.match(handover[2], /the epic could not be checked/);
  assert.equal(await t.gaps.sweep(Date.now()), false);
  assert.equal(t.jobs.epicGaps.get('owner/repo#9'), record);
  assert.equal(t.calls.filter((call) => Array.isArray(call) && call[0] === 'human').length, 1);
});
test('watcher records a genuine Not met finding when the epic review finishes', async () => {
  const job = {
    key: 'owner/repo#9',
    label: 'epic_done',
    status: 'running',
    started: Date.now() - 2000,
    conversation_id: 'conv',
    created: 1,
  };
  const t = make(job);
  assert.equal(await watcherFor(t, job, { cloneFailure: false }).poll(job, Date.now()), true);
  assert.equal(job.status, 'done');
  assert.equal(t.jobs.epicGaps.size, 1);
  assert.ok(t.jobs.epicGaps.has('owner/repo#9'));
});

for (const infra_kind of ['clone', 'provider']) {
  test(`sweep does not let an older exhausted ${infra_kind} retry mask a stalled re-review`, async () => {
    const job = { label: 'epic_done', status: 'failed', infra_kind, created: 1, finished: 4 };
    const t = make(job);
    t.gaps.config.routes.set('epic_done', { kind: 'epic_done' });
    t.gaps.config.epicGapStallMinutes = 1;
    t.jobs.epicGaps.set('owner/repo#9', {
      repository: 'owner/repo',
      issue: 9,
      at: 5,
      rereview_at: 10_000,
      rereview: true,
      replans: 1,
    });
    assert.equal(await t.gaps.sweep(120_000), true);
    assert.equal(t.jobs.epicGaps.get('owner/repo#9').reason, 'the epic review did not decide');
    assert.deepEqual(
      t.calls.map((call) => call[3]),
      ['epic_gaps'],
    );
  });
}
