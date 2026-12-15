// @ts-nocheck -- shares the deliberately loose direct-mode fixtures.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { WORKER, build, ctx, event, repo, starts } from './helpers/direct.ts';

const label = 'ai:release';
const config = {
  LABEL_ROUTES: JSON.stringify({
    'ai:ready': { profile: WORKER, tier: 'free' },
    [label]: { profile: WORKER, tier: 'free', on: 'release' },
  }),
  RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
  HUMAN_LOGIN: 'marcel',
  RELEASE_ALLOWED_SENDERS: 'other',
};
const request = (number = 850, login = 'marcel') =>
  event(label, number, { native_label_added: label, sender: { login }, label_event: true, previous_labels: [] });
const evidence = (issue = 850, login = 'marcel', deliveryId = 'delivery-1') => ({
  repository: repo,
  issue,
  label,
  login,
  deliveryId,
});

test('authorized evidence is durable, creator cannot be replaced, and scheduler still holds the job', async () => {
  const { dispatcher, jobs } = await build(config);
  const proof = evidence();
  assert.equal((await dispatcher.enqueueRelease(request(), proof)).status, 'queued');
  assert.equal(jobs.list().length, 1);
  assert.deepEqual(jobs.list()[0].releaseAuthorization, proof);
  assert.equal(jobs.list()[0].event.native_label_added, undefined);
  assert.equal((await dispatcher.enqueueRelease(request(), proof)).status, 'release_replay');
  assert.equal(
    (await dispatcher.enqueueRelease(request(850, 'other'), evidence(850, 'other', 'delivery-2'))).status,
    'duplicate_job',
  );
  assert.equal(jobs.list()[0].releaseAuthorization.login, 'marcel');
  await dispatcher.tick();
  assert.equal(jobs.list()[0].status, 'queued');
  assert.deepEqual(starts(), []);

  const reboot = await build(config);
  assert.deepEqual(reboot.jobs.list()[0].releaseAuthorization, proof);
  assert.equal((await reboot.dispatcher.enqueueRelease(request(), proof)).status, 'release_replay');
});

test('one verified delivery cannot be admitted concurrently under two ticket keys', async () => {
  const { dispatcher, jobs } = await build(config);
  const results = await Promise.all([
    dispatcher.enqueueRelease(request(850), evidence(850)),
    dispatcher.enqueueRelease(request(851), evidence(851)),
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['queued', 'release_replay']);
  assert.equal(jobs.list().length, 1);
  assert.deepEqual(starts(), []);
});

test('one active legacy release holds the repository slot across restart, not other repositories', async () => {
  const otherRepo = 'owner/other';
  const options = {
    ...config,
    ALLOWED_REPOS: repo + ',' + otherRepo,
    RELEASE_REPOS: JSON.stringify({ [repo]: {}, [otherRepo]: {} }),
  };
  const { dispatcher } = await build(options);
  const responses = await Promise.all([
    dispatcher.enqueueRelease(request(), evidence()),
    dispatcher.enqueueRelease(request(851), evidence(851, 'marcel', 'delivery-2')),
  ]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), ['queued', 'release_repository_busy']);
  const reboot = await build(options);
  assert.equal(
    (await reboot.dispatcher.enqueueRelease(request(851), evidence(851, 'marcel', 'delivery-2'))).status,
    'release_repository_busy',
  );
  const otherRequest = request(851);
  otherRequest.repository.full_name = otherRepo;
  assert.equal(
    (
      await reboot.dispatcher.enqueueRelease(otherRequest, {
        ...evidence(851, 'marcel', 'delivery-2'),
        repository: otherRepo,
      })
    ).status,
    'queued',
  );
  reboot.dispatcher.forge.blocks = async () => [];
  await reboot.dispatcher.onClosed({ ...request(), type: 'issues.closed', action: 'closed' });
  assert.equal(reboot.jobs.list().find((job) => job.event.issue.number === 850).result, 'release_request_closed');
  const afterClose = await build(options);
  assert.equal(
    (await afterClose.dispatcher.enqueueRelease(request(851), evidence(851, 'marcel', 'delivery-2'))).status,
    'queued',
  );
  assert.equal((await afterClose.dispatcher.enqueueRelease(request(), evidence())).status, 'release_replay');
  await afterClose.dispatcher.tick();
  assert.equal(afterClose.jobs.list(true).length, 2);
  assert.deepEqual(starts(), []);
});

test('a missed issue-close event is recovered without cancelling ordinary queued work', async () => {
  const { dispatcher } = await build(config);
  assert.equal((await dispatcher.enqueueRelease(request(), evidence())).status, 'queued');
  assert.equal((await dispatcher.enqueue(event('ai:ready', 853), { wake: false })).status, 'queued');
  const reboot = await build(config);
  const reads = [];
  reboot.dispatcher.forge.getIssue = async (repo, issue) => {
    reads.push(issue);
    return { number: issue, state: 'closed' };
  };
  assert.equal(await reboot.dispatcher.ticketCleanup.sweepClosed(ctx.clock), true);
  assert.deepEqual(reads, [850]);
  assert.equal(reboot.jobs.list().find((job) => job.event.issue.number === 850).result, 'release_request_closed');
  assert.equal(reboot.jobs.list().find((job) => job.event.issue.number === 853).status, 'queued');
  assert.equal(
    (await reboot.dispatcher.enqueueRelease(request(851), evidence(851, 'marcel', 'delivery-2'))).status,
    'queued',
  );
});

test('a restored running release reserves its slot even when its label is retired', async () => {
  const { dispatcher, jobs } = await build(config);
  assert.equal((await dispatcher.enqueueRelease(request(), evidence())).status, 'queued');
  Object.assign(jobs.list()[0], { status: 'running', conversation_id: 'former-release', started: ctx.clock });
  await jobs.persist(ctx.clock);
  const nextLabel = 'ai:release-again';
  const options = {
    ...config,
    LABEL_ROUTES: JSON.stringify({ [nextLabel]: { profile: WORKER, tier: 'free', on: 'release' } }),
  };
  const reboot = await build(options);
  const newRequest = { ...request(851), label: nextLabel, native_label_added: nextLabel };
  const newProof = { ...evidence(851, 'marcel', 'delivery-2'), label: nextLabel };
  assert.equal((await reboot.dispatcher.enqueueRelease(newRequest, newProof)).status, 'release_repository_busy');
  Object.assign(reboot.jobs.list()[0], { status: 'done', finished: ctx.clock });
  await reboot.jobs.persist(ctx.clock);
  assert.equal((await reboot.dispatcher.enqueueRelease(newRequest, newProof)).status, 'queued');
  assert.deepEqual(starts(), []);
});

test('release provenance, even malformed on disk, cannot become an issue worker after route remapping', async () => {
  const { dispatcher } = await build(config);
  assert.equal((await dispatcher.enqueueRelease(request(), evidence())).status, 'queued');
  const file = join(ctx.dir, 'jobs.json');
  const disk = JSON.parse(await readFile(file, 'utf8'));
  delete disk.jobs[0].heldRelease; // pre-existing version of the ledger
  disk.jobs[0].releaseAuthorization = null;
  await writeFile(file, JSON.stringify(disk));
  const options = {
    ...config,
    HUMAN_LOGIN: 'other',
    LABEL_ROUTES: JSON.stringify({ [label]: { profile: WORKER, tier: 'free', on: 'issue' } }),
  };
  const reboot = await build(options);
  assert.equal(reboot.jobs.list()[0].releaseAuthorization, undefined);
  assert.equal(reboot.jobs.list()[0].heldRelease, true);
  await reboot.jobs.persist(ctx.clock);
  const secondBoot = await build(options);
  assert.equal(secondBoot.jobs.list()[0].heldRelease, true);
  await secondBoot.dispatcher.tick();
  assert.deepEqual(starts(), []);
  assert.equal(secondBoot.jobs.list()[0].status, 'queued');
});

test('generic and synthetic enqueue pathways cannot grant authorization or enqueue a release', async () => {
  const { dispatcher, jobs } = await build(config);
  for (const forged of [
    request(),
    { ...request(), type: 'issues.opened' },
    { ...request(), type: 'pull_request.labeled', pull_request: { number: 10 } },
    { ...request(), label_event: false, sender: { login: null } },
    { ...request(), type: 'issue.restarted', restart: true },
  ]) {
    assert.equal((await dispatcher.enqueue(forged, { wake: false })).status, 'release_not_admitted');
    assert.equal((await dispatcher.enqueueOne(forged, { wake: false })).status, 'release_not_admitted');
  }
  assert.deepEqual(jobs.list(), []);
  assert.equal((await dispatcher.enqueue(event('ai:ready', 853), { wake: false })).status, 'queued');
  await dispatcher.tick();
  assert.equal(jobs.list()[0].status, 'running');
  assert.equal(starts().length, 1);
});

test('incomplete or mismatched evidence does not grant authorization or write to the forge', async () => {
  const { dispatcher, jobs } = await build(config);
  for (const mismatch of [
    { repository: 'owner/other' },
    { issue: 851 },
    { label: 'ai:other' },
    { login: 'other' },
    { deliveryId: ' ' },
  ]) {
    assert.equal(
      (await dispatcher.enqueueRelease(request(), { ...evidence(), ...mismatch })).status,
      'release_not_confirmed',
    );
  }
  for (const invalid of [
    { native_label_added: undefined },
    { type: 'issues.opened' },
    { type: 'pull_request.labeled', pull_request: { number: 1 } },
    { native_label_added: 'ai:other' },
  ]) {
    assert.equal(
      (await dispatcher.enqueueRelease({ ...request(), ...invalid }, evidence())).status,
      'release_not_confirmed',
    );
  }
  assert.deepEqual(jobs.list(), []);
  assert.deepEqual(ctx.calls, []);
});

test('denial removes only the unauthorized release label and comments once', async () => {
  const { dispatcher, jobs } = await build(config);
  const writes = [];
  dispatcher.forge.labelsOf = async () => [
    { id: 64, name: label },
    { id: 65, name: 'unrelated' },
  ];
  dispatcher.forge.removeLabel = async (...args) => {
    writes.push(['removeLabel', ...args]);
  };
  dispatcher.forge.addComment = async (...args) => {
    writes.push(['addComment', ...args]);
  };
  const received = request(850, 'stranger');
  received.issue.labels.push('unrelated');
  assert.equal((await dispatcher.enqueueRelease(received, evidence(850, 'stranger'))).status, 'release_denied');
  assert.deepEqual(
    writes.map(([method]) => method),
    ['removeLabel', 'addComment'],
  );
  assert.deepEqual(writes[0].slice(1), [repo, 850, { id: 64, name: label }, 'issue']);
  assert.match(writes[1][3], /not authorized/);
  assert.deepEqual(jobs.list(), []);
  assert.deepEqual(starts(), []);
});

test('ledger keeps legacy jobs but strips malformed release authorization', async () => {
  const { jobs } = await build(config);
  for (const [number, proof] of [
    [850, undefined],
    [851, { ...evidence(851), login: '' }],
    [852, { ...evidence(852), issue: 1.5 }],
  ]) {
    jobs.add({
      key: repo + '#' + number + ':' + label,
      label,
      event: request(number),
      status: 'queued',
      created: ctx.clock,
      releaseAuthorization: proof,
    });
  }
  await jobs.persist(ctx.clock);
  const file = join(ctx.dir, 'jobs.json');
  const onDisk = JSON.parse(await readFile(file, 'utf8'));
  onDisk.jobs[1].releaseAuthorization = [];
  await writeFile(file, JSON.stringify(onDisk));
  const reboot = await build(config);
  assert.equal(reboot.jobs.list().length, 3);
  assert.ok(reboot.jobs.list().every((job) => job.releaseAuthorization === undefined));
});
