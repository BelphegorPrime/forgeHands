// @ts-nocheck -- replay fixtures share the deliberately loose direct test helpers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INFRA_RETRY_LIMIT } from '../src/agent/infra-failure.ts';
import {
  API,
  buildVerdict,
  buildSensitive,
  commentsOf,
  ctx,
  prWith,
  reviewJob,
  sensitiveRoutes,
} from './helpers/direct.ts';

const cloneJob = (job) => ({
  ...job,
  status: 'queued',
  infra_kind: 'clone',
  verdict_retry: undefined,
  started: undefined,
  conversation_id: undefined,
});

test('queued clone retry does not spend the verdict retry or escalate', async () => {
  const { dispatcher, jobs, forgejo } = await buildVerdict(prWith([]));
  const job = jobs.add(cloneJob(reviewJob()));
  await dispatcher.deliveryCheck.checkVerdict(job);
  assert.equal(job.verdict_retry, undefined);
  assert.equal(job.status, 'queued');
  assert.deepEqual(forgejo.wrote(), []);
});

test('queued clone retry does not hand a security review over', async () => {
  const { dispatcher, jobs, forgejo } = await buildSensitive(['compose.yaml']);
  const job = jobs.add(cloneJob({ ...reviewJob(), label: 'sensitive:review' }));
  await dispatcher.securityReview.checkSecurityReview(job);
  await dispatcher.securityReview.handOverAfterSecurity(job);
  assert.equal(job.verdict_retry, undefined);
  assert.equal(job.status, 'queued');
  assert.deepEqual(
    forgejo.calls.filter((call) => call.method === 'POST'),
    [],
  );
});

test('ordinary missing verdict retains the existing retry and escalation behavior', async () => {
  const { dispatcher, jobs, forgejo } = await buildVerdict(prWith([]));
  const job = jobs.add(reviewJob());
  await dispatcher.deliveryCheck.checkVerdict(job);
  assert.equal(job.verdict_retry, 1);
  job.status = 'done';
  await dispatcher.deliveryCheck.checkVerdict(job);
  assert.ok(forgejo.wrote().includes('POST /issues/34/comments'));
});

test('clone retry does not remove existing approval', async () => {
  const { dispatcher, jobs, forgejo } = await buildVerdict(prWith(['ai:approved']));
  const job = jobs.add(cloneJob(reviewJob()));
  await dispatcher.deliveryCheck.checkVerdict(job);
  assert.deepEqual(
    forgejo.calls.filter((call) => call.method === 'DELETE'),
    [],
  );
  assert.deepEqual(forgejo.wrote(), []);
});

async function replayCloneFailure({ label = 'ci:success', labels = [], infra_retry } = {}) {
  const routes = {
    ...prWith(labels),
    'GET /api/v1/user': { login: 'openhands' },
    ['GET ' + API + '/issues/34/comments']: [
      {
        user: { login: 'openhands' },
        created_at: new Date(ctx.clock).toISOString(),
        body: "fatal: could not read Username for 'https://x' git clone failed",
      },
    ],
  };
  const { dispatcher, jobs, forgejo } = await buildVerdict(routes, { LABEL_ROUTES: sensitiveRoutes() });
  const job = jobs.add({ ...reviewJob(), label, infra_retry });
  ctx.states['conv-r'] = 'finished';
  await dispatcher.tick();
  return { job, forgejo };
}

for (const [label, labels] of [
  ['ci:success', []],
  ['ci:success', ['ai:approved']],
  ['sensitive:review', ['ai:approved']],
]) {
  test(`${label} clone failure requeues without a verdict or label changes (${labels.join(', ') || 'unapproved'})`, async () => {
    const { job, forgejo } = await replayCloneFailure({ label, labels });
    assert.equal(job.status, 'queued');
    assert.equal(job.infra_kind, 'clone');
    assert.equal(job.infra_retry, 1);
    assert.equal(job.verdict_retry, undefined);
    assert.deepEqual(forgejo.wrote(), []);
  });
}

test('exhausted clone retries report an uncheckable pull request without withdrawing approval', async () => {
  const { job, forgejo } = await replayCloneFailure({ labels: ['ai:approved'], infra_retry: INFRA_RETRY_LIMIT });
  assert.equal(job.status, 'failed');
  assert.equal(job.verdict_retry, undefined);
  assert.deepEqual(forgejo.wrote(), ['POST /issues/34/comments', 'POST /issues/34/labels']);
  assert.match(commentsOf(forgejo)[0], /pull request could not be checked: infrastructure/);
  assert.doesNotMatch(commentsOf(forgejo)[0], /NOT OK|ended twice without a verdict/i);
});
