// @ts-nocheck -- shares dispatcher and forge fixtures with the direct-mode tests.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { buildPrompt } from '#src/agent/prompt.js';
import { completeReleasePlanReview, releasePlanReviewMarker } from '#src/release/plan-completion.js';
import { recordReleasePlanRequest } from '#src/release/plan-intake.js';
import { materializeReleasePlan } from '#src/release/plan-materialize.js';
import { saveReleasePlanProposal } from '#src/release/plan-proposal-store.js';
import { parseReleasePlanRequest } from '#src/release/plan-request.js';
import { buildEpic, ctx, event, issue, repo, starts } from '../helpers/direct.ts';

const body = 'Version: 1.1.0\nTheme: Queue\nMax features: 2\nOff limits: API\nBreaking: no';
const head = 'a'.repeat(40);
const actor = 'review-bot';
const number = 17;
const native = '/api/v1/repos/' + repo;

async function fixture(breaking = false) {
  const planBody = body.replace('Breaking: no', 'Breaking: ' + (breaking ? 'yes' : 'no'));
  const parent = issue(number, 'open', {
    title: 'Themed release plan',
    body: planBody,
    labels: [{ name: 'ai:close' }],
  });
  const children = [
    issue(20, 'open', { repository: { full_name: repo } }),
    issue(21, 'closed', { repository: { full_name: repo } }),
  ];
  let tip = head;
  let comments = [];
  let release;
  let lost = false;
  const { config, jobs, dispatcher, forgejo } = await buildEpic(
    {
      ['GET ' + native]: { default_branch: 'main' },
      ['GET ' + native + '/branches/main']: () => ({ commit: { id: tip } }),
      ['GET ' + native + '/issues/' + number]: () => parent,
      ['GET ' + native + '/issues/' + number + '/dependencies']: () => children,
      ['GET ' + native + '/issues/' + number + '/comments']: () => comments,
      'GET /api/v1/user': { login: actor, id: 8 },
      ['GET ' + native + '/issues']: () =>
        release ? [{ ...release, user: { login: 'other' }, number: 900 }, release] : [],
      ['POST ' + native + '/issues']: (_url, input) => {
        assert.deepEqual(Object.keys(input).sort(), ['body', 'title']);
        release = issue(42, 'open', { ...input, user: { login: actor } });
        if (lost) throw Error('lost response after acceptance');
        return release;
      },
    },
    {
      FORGEJO_RELEASE_PLAN_FROM: '1970-01-01T00:00:00Z',
      RELEASE_BREAKING_MAJOR_PROPOSAL: breaking ? 'on' : 'off',
      HUMAN_LOGIN: 'marcel',
      RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
    },
  );
  const directory = config.dataFile + '.release-plans';
  await mkdir(directory, { mode: 0o700 });
  const request = parseReleasePlanRequest(planBody);
  const identity = { repository: repo, issue: number };
  assert.equal(
    (
      await recordReleasePlanRequest(
        directory,
        {
          ...identity,
          commentId: 1,
          author: 'marcel',
          createdAt: 1000,
        },
        async () => parent,
      )
    ).status,
    'recorded',
  );
  const bound = await saveReleasePlanProposal(directory, {
    ...identity,
    request: request.request,
    baseline: '1.0.0',
    sourceCommit: 'c'.repeat(40),
    features: [
      { title: 'First', reason: 'Reason one', size: 'S', breaking: false },
      { title: 'Second', reason: 'Reason two', size: 'S', breaking },
    ],
  });
  assert.equal(bound.status, 'proposed');
  assert.equal(
    (
      await materializeReleasePlan({
        directory,
        enabled: true,
        dryRun: false,
        bound,
        signedSelection: { ...identity, body: '/forgehands plan select ' + bound.digest + ' f1,f2' },
        proposeNextMajor: breaking,
        forge: {
          readParent: async () => parent,
          ensureMilestone: async () => 3,
          createMilestonedIssue: async (_repo, title) => (title === 'First' ? 20 : 21),
          dependencies: async () => [20, 21],
          addDependency: async () => assert.fail('already linked by fixture'),
        },
      })
    ).status,
    'materialized',
  );
  const enqueue = () => dispatcher.startEpicReview(event('ai:close', number), parent);
  const end = (job, overrides = {}) => {
    Object.assign(job, {
      status: 'done',
      result: 'finished',
      started: 1_000_000,
      finished: 1_004_000,
      conversation_id: 'review-session',
      ...overrides,
    });
    ctx.clock = 1_004_000;
  };
  const publishReview = (job, login = actor, verdict = 'OK') => {
    const marker = releasePlanReviewMarker(job.event.epic.release_plan_review, job.event.epic.head_sha);
    comments = [
      {
        id: 91,
        created_at: new Date(1_002_000).toISOString(),
        user: { login },
        body:
          '## Verdict: ' + verdict + '\nVerified both acceptance criteria and checked the pinned branch.\n' + marker,
      },
    ];
  };
  const close = () => Object.assign(parent, { state: 'closed', closed_at: new Date(1_003_000).toISOString() });
  return {
    config,
    jobs,
    dispatcher,
    forgejo,
    children,
    enqueue,
    publishReview,
    end,
    close,
    parent,
    setTip: (value) => {
      tip = value;
    },
    lostResponse: () => {
      lost = true;
    },
    release: () => release,
  };
}

test('Epic review creates one inert Release ticket only for its verified closed scope on the current head', async () => {
  const f = await fixture();
  assert.equal(await f.enqueue(), false);
  f.children[0].state = 'closed';
  assert.equal(await f.enqueue(), true);
  const job = f.jobs.list().find((item) => item.event.type === 'epic.done');
  assert.equal(job.event.epic.head_sha, head);
  const prompt = buildPrompt(job.event, f.config);
  assert.match(prompt, /the exact commit a{40}/);
  assert.match(prompt, /## Verdict: OK/);
  assert.ok(prompt.includes(releasePlanReviewMarker(job.event.epic.release_plan_review, head)));
  f.end(job);

  f.publishReview(job, 'untrusted');
  f.close();
  assert.equal(await f.dispatcher.epicGaps.review(job), 'closed');
  assert.equal(f.release(), undefined);
  f.publishReview(job, actor, 'NOT OK');
  await f.dispatcher.epicGaps.review(job);
  assert.equal(f.release(), undefined);
  f.publishReview(job);
  f.setTip('b'.repeat(40));
  await f.dispatcher.epicGaps.review(job);
  assert.equal(f.release(), undefined);
  f.setTip(head);
  f.children[0].state = 'open';
  await f.dispatcher.epicGaps.review(job);
  assert.equal(f.release(), undefined);
  f.children[0].state = 'closed';
  f.children[0].repository = { full_name: 'owner/not-this-repository' };
  await f.dispatcher.epicGaps.review(job);
  assert.equal(f.release(), undefined);
  f.children[0].repository = { full_name: repo };

  f.lostResponse();
  await f.dispatcher.epicGaps.review(job);
  assert.equal(f.release().title, 'Release 1.1.0');
  assert.deepEqual(f.release().labels, []);
  assert.match(f.release().body, /Reviewed commit: `a{40}`/);
  assert.match(f.release().body, /Delivered features: #20, #21/);
  assert.doesNotMatch(f.release().body, /ai:release|^\/forgehands release$/m);
  assert.deepEqual(await completeReleasePlanReview(f.config, f.dispatcher.forge, job, ctx.clock), {
    status: 'already_created',
    number: 42,
  });
  assert.equal(f.forgejo.calls.filter((call) => call.method === 'POST' && call.path === native + '/issues').length, 1);
  assert.deepEqual(starts(), []);
});

test('a breaking feature in a minor plan opens its Release ticket as a proposed next major', async () => {
  const f = await fixture(true);
  f.children[0].state = 'closed';
  f.children[1].state = 'closed';
  assert.equal(await f.enqueue(), true);
  const job = f.jobs.list().find((item) => item.event.type === 'epic.done');
  f.end(job);
  f.publishReview(job);
  f.close();
  f.lostResponse();
  await f.dispatcher.epicGaps.review(job);
  assert.equal(f.release().title, 'Release 2.0.0');
  assert.match(f.release().body, /^Version: 2\.0\.0 \(major proposed: a selected feature is breaking\)$/m);
  assert.doesNotMatch(f.release().body, /ai:release|^\/forgehands release$/m);
  assert.equal(f.forgejo.calls.filter((call) => call.method === 'POST' && call.path === native + '/issues').length, 1);
});
