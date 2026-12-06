// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeEvent } from '../src/webhook/events.ts';
import { isBodyEdit } from '../src/types.ts';
import { buildCi, ciEvent } from './helpers/direct.ts';
import { workspaceName } from '../src/agent/prompt.ts';

const repo = 'owner/hello';
const sha = 'abcdef0123456789abcdef0123456789abcdef01';
const head = { ref: 'ai/issue-5', sha, repo: { full_name: repo } };
const pull = { number: 12, state: 'open', merged: false, head };
const payload = {
  action: 'edited', changes: { body: { from: 'old body' } },
  repository: { full_name: repo }, pull_request: pull, sender: { login: 'author' },
};
const normalize = (overrides = {}, allowed = new Set([repo])) =>
  normalizeEvent('pull_request', { ...payload, ...overrides }, allowed, [], { branchPushes: true });

test('a body edit on an open agent pull request normalizes with its head and sender', () => {
  const event = normalize();
  assert.equal(event?.type, 'pull_request.body_edited');
  assert.ok(event && isBodyEdit(event));
  assert.equal(event.pull_request, 12);
  assert.equal(event.after, sha);
  assert.equal(event.branch, 'ai/issue-5');
  assert.equal(event.sender.login, 'author');
});

test('a title-only edit does not normalize as a body edit', () => {
  assert.equal(normalize({ changes: { title: { from: 'old title' } } }), null);
});

test('an edit on a non-agent branch is ignored', () => {
  assert.equal(normalize({ pull_request: { ...pull, head: { ...head, ref: 'feature/x' } } }), null);
});

test('a body edit on a fork pull request is ignored', () => {
  assert.equal(normalize({ pull_request: { ...pull, head: { ...head, repo: { full_name: 'fork/hello' } } } }), null);
});

test('opening an agent pull request still normalizes as a branch push', () => {
  assert.equal(normalize({ action: 'opened' })?.type, 'push.branch');
});

test('body edits require an allowed repository, an open unmerged pull request and a valid head SHA', () => {
  assert.equal(normalize({}, new Set()), null);
  assert.equal(normalize({ pull_request: { ...pull, state: 'closed' } }), null);
  assert.equal(normalize({ pull_request: { ...pull, merged: true } }), null);
  assert.equal(normalize({ pull_request: { ...pull, head: { ...head, sha: 'bad' } } }), null);
  assert.equal(normalize({ pull_request: { ...pull, head: { ref: head.ref, sha } } })?.type, 'pull_request.body_edited');
});


test('a second review of the same head is a duplicate job', async () => {
  const { dispatcher: dispatchReview, jobs: reviewJobs } = await buildCi({ state: 'success', total_count: 1 });
  const reviewEvent = ciEvent('success');
  assert.ok(['queued', 'deferred'].includes((await dispatchReview.enqueue(reviewEvent)).status));
  assert.equal((await dispatchReview.enqueue(reviewEvent)).status, 'duplicate_job');
  assert.equal(reviewJobs.list()[0].key, 'owner/hello#26:ci:success:abcdef01');
});

test('a re-review of a head that has a review is queued under a :rereview key', async () => {
  const { dispatcher: dispatchRereview, jobs: rereviewJobs } = await buildCi({ state: 'success', total_count: 1 });
  const rereviewEvent = ciEvent('success');
  assert.ok(['queued', 'deferred'].includes((await dispatchRereview.enqueue(rereviewEvent)).status));
  const originalKey = rereviewJobs.list()[0].key;
  assert.ok(['queued', 'deferred'].includes((await dispatchRereview.enqueue({ ...rereviewEvent, rereview: true })).status));
  assert.equal(rereviewJobs.list()[0].key, originalKey);
  assert.ok(rereviewJobs.list().some((job) => job.key.endsWith(':abcdef01:rereview')));
});

test('a second re-review of the same head is a duplicate job', async () => {
  const { dispatcher: secondRereviewDispatcher } = await buildCi({ state: 'success', total_count: 1 });
  const secondRereviewEvent = ciEvent('success');
  assert.ok(['queued', 'deferred'].includes((await secondRereviewDispatcher.enqueue({ ...secondRereviewEvent, rereview: true })).status));
  assert.equal((await secondRereviewDispatcher.enqueue({ ...secondRereviewEvent, rereview: true })).status, 'duplicate_job');
});

test('a re-review clones into -rereview-<sha8> and a normal review into -review-<sha8>', () => {
  assert.equal(workspaceName(ciEvent('success')), 'owner-hello-issue-26-review-abcdef01');
  assert.equal(workspaceName({ ...ciEvent('success'), rereview: true }), 'owner-hello-issue-26-rereview-abcdef01');
  assert.ok(workspaceName({ ...ciEvent('failure'), rereview: true }).endsWith('-fix-abcdef01'));
});

async function bodyReview(finding = 'Add acceptance evidence to the PR body.') {
  const { dispatcher, jobs } = await buildCi({ state: 'success', total_count: 1 }, { MIN_REVIEW_CHARS: '1' });
  Object.assign(dispatcher.forge, {
    agentLogin: async () => 'openhands',
    getPull: async () => pull,
  });
  Object.assign(dispatcher.merger.forge, {
    commitTime: async () => '2026-11-15T10:00:00Z',
    listComments: async () => [{ user: { login: 'openhands' }, created_at: '2026-11-15T11:00:00Z', body: '## Verdict: NOT OK\nReviewed head: ' + sha + '\n' + finding }],
  });
  return { dispatcher, jobs, event: normalize({ sender: { login: 'OpenHands' } }) };
}

test('agent body edit queues one same-head re-review and suppresses the stuck watchdog', async () => {
  const { dispatcher, jobs, event } = await bodyReview();
  assert.equal(await dispatcher.onBodyEdit(event), 'queued');
  assert.equal(jobs.list().length, 1);
  const [job] = jobs.list();
  assert.equal(job.event.ci.commit_sha, sha);
  assert.match(job.key, /:rereview$/);
  assert.equal(await dispatcher.sweep.stuckReason(repo, pull, job.event, sha), null);
  job.status = 'done';
  assert.equal(await dispatcher.onBodyEdit(event), 'rereview_used');
  assert.equal(jobs.list().length, 1);
});

test('body edits from another user or with a code finding do not queue reviews', async () => {
  const { dispatcher, jobs, event } = await bodyReview('Add acceptance evidence for src/foo.ts.');
  assert.equal(await dispatcher.onBodyEdit({ ...event, sender: { login: 'author' } }), 'not_agent_edit');
  assert.equal(await dispatcher.onBodyEdit(event), 'not_body_only');
  assert.equal(jobs.list().length, 0);
});

test('namesOnlyBody requires actual findings and rejects code references', async () => {
  const { namesOnlyBody } = await import('../src/agent/dispatch.ts');
  assert.equal(namesOnlyBody(['## Verdict: NOT OK', 'Reviewed head: ' + sha, 'Add acceptance evidence.']), true);
  assert.equal(namesOnlyBody(['Verdict: NOT OK', 'Reviewed head: ' + sha, 'Add acceptance evidence to src/foo.ts.']), false);
  assert.equal(namesOnlyBody(['Update the PR body.', 'Fix the tests.']), false);
  assert.equal(namesOnlyBody(['Update the PR body with `foo`.']), false);
  assert.equal(namesOnlyBody(['Verdict: NOT OK']), false);
  assert.equal(namesOnlyBody(['## Verdict: NOT OK', 'Reviewed head: ' + sha]), false);

  assert.equal(namesOnlyBody([]), false);
});
