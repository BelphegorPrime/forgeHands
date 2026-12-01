// @ts-nocheck -- replay fixtures share the deliberately loose direct test helpers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildVerdict, buildSensitive, ciEvent, ctx, prWith, reviewJob } from './helpers/direct.ts';

const cloneJob = (job) => ({ ...job, status: 'queued', infra_kind: 'clone', verdict_retry: undefined, started: undefined, conversation_id: undefined });

test('queued clone retry does not spend the verdict retry or escalate', async () => {
  const { dispatcher, jobs, forgejo } = await buildVerdict(prWith([]));
  const job = jobs.add(cloneJob(reviewJob()));
  await dispatcher.checkVerdict(job);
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
  assert.deepEqual(forgejo.calls.filter((call) => call.method === 'POST'), []);
});

test('ordinary missing verdict retains the existing retry and escalation behavior', async () => {
  const { dispatcher, jobs, forgejo } = await buildVerdict(prWith([]));
  const job = jobs.add(reviewJob());
  await dispatcher.checkVerdict(job);
  assert.equal(job.verdict_retry, 1);
  job.status = 'done';
  await dispatcher.checkVerdict(job);
  assert.ok(forgejo.wrote().includes('POST /issues/34/comments'));
});

test('clone retry does not remove existing approval', async () => {
  const { dispatcher, jobs, forgejo } = await buildVerdict(prWith(['ai:approved']));
  const job = jobs.add(cloneJob(reviewJob()));
  await dispatcher.checkVerdict(job);
  assert.deepEqual(forgejo.calls.filter((call) => call.method === 'DELETE'), []);
  assert.deepEqual(forgejo.wrote(), []);
});
