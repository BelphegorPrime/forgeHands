// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { controlSnapshot } from '#src/agent/control.js';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import { ctx, env, event, fakeApi, finishAll, quiet, starts } from './helpers/direct.ts';

async function setup({ latchStarts = true, logger = quiet } = {}) {
  const config = loadConfig(env({ ALLOWED_REPOS: 'owner/hello', MAX_CONCURRENT: '5', MAX_RUNS_PER_HOUR: '1000' }));
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  let arrive;
  let release;
  const arrived = new Promise((resolve) => (arrive = resolve));
  const latch = new Promise((resolve) => (release = resolve));
  const base = fakeApi();
  const api = async (url, request) => {
    const path = new URL(url).pathname;
    if (latchStarts && request.method === 'POST' && path.startsWith('/api/conversations')) {
      arrive();
      await latch;
    }
    return base(url, request);
  };
  const dispatcher = createDispatcher(config, jobs, api, logger, () => ctx.clock);
  function seed(number) {
    const e = event('ai:ready', number, {
      repository: {
        full_name: 'owner/hello',
        clone_url: 'https://forge.example/owner/hello.git',
        default_branch: 'main',
      },
    });
    return jobs.add({
      key: `owner/hello#${number}:ai:ready`,
      label: 'ai:ready',
      event: e,
      status: 'queued',
      created: ctx.clock + number,
    });
  }
  return { jobs, dispatcher, arrived, release, seed };
}
test('a drain is not acknowledged until the earlier start is recorded', async () => {
  const { jobs, dispatcher, arrived, release, seed } = await setup();
  const job = seed(1);
  const order = [];
  const starting = dispatcher.startJob(job, ctx.clock).then((value) => {
    order.push('start resolved');
    return value;
  });
  await arrived;
  let settled = false;
  const control = dispatcher.changeControl('drain', {}, 'maintenance').then(() => {
    settled = true;
    order.push('control resolved');
  });
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(jobs.meta.control, undefined);
  release();
  await Promise.all([starting, control]);
  assert.equal(job.status, 'running');
  assert.equal(jobs.meta.control.global.action, 'drain');
  assert.ok(order.indexOf('start resolved') < order.indexOf('control resolved'));
});

test('no start overtakes a queued control write', async () => {
  const { jobs, dispatcher, arrived, release, seed } = await setup();
  const first = seed(1);
  const second = seed(2);
  const starting = dispatcher.startJob(first, ctx.clock);
  await arrived;
  const control = dispatcher.changeControl('pause', {}, 'x');
  const later = dispatcher.startJob(second, ctx.clock);
  release();
  await Promise.all([starting, control, later]);
  assert.equal(second.status, 'queued');
  assert.equal(starts().length, 1);
  assert.equal(jobs.meta.control.global.action, 'pause');
});

test('a rejected control write keeps the prior state and the next write and pass succeed', async () => {
  const { jobs, dispatcher, seed } = await setup({ latchStarts: false });
  seed(1);
  await dispatcher.changeControl('pause', {}, 'first');
  const write = jobs.write;
  jobs.write = async () => {
    throw new Error('write failed');
  };
  try {
    await assert.rejects(dispatcher.changeControl('resume', {}, 'second'), /write failed/);
    assert.equal(jobs.meta.control.global.action, 'pause');
    assert.equal(jobs.meta.control.global.reason, 'first');
  } finally {
    jobs.write = write;
  }
  await dispatcher.changeControl('resume', {}, 'third');
  await dispatcher.tick();
  assert.equal(starts().length, 1);
});

test('a failed write queued behind a start does not block later starts', async () => {
  const { jobs, dispatcher, arrived, release, seed } = await setup();
  const first = seed(1);
  const second = seed(2);
  const write = jobs.write;
  jobs.write = async (now) => {
    if (jobs.meta.control?.global?.action === 'pause') throw new Error('write failed');
    await write.call(jobs, now);
  };
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.once('unhandledRejection', onUnhandled);
  try {
    const starting = dispatcher.startJob(first, ctx.clock);
    await arrived;
    const rejected = assert.rejects(dispatcher.changeControl('pause', {}, 'maintenance'), /write failed/);
    const later = dispatcher.startJob(second, ctx.clock);
    release();
    await Promise.all([starting, rejected, later]);
    assert.equal(first.status, 'running');
    assert.equal(second.status, 'running');
    assert.equal(starts().length, 2);
    // Give Node a turn to report any rejection leaked by the gate's internal promise.
    await setImmediate();
    assert.deepEqual(unhandled, []);
  } finally {
    release();
    jobs.write = write;
    process.off('unhandledRejection', onUnhandled);
  }
});

test('a drain is not complete while its run is active', async () => {
  const { jobs, dispatcher, seed } = await setup({ latchStarts: false });
  await dispatcher.startJob(seed(1), ctx.clock);
  await dispatcher.changeControl('drain', {}, 'maintenance');
  const global = () => controlSnapshot(jobs).find((entry) => entry.scope === 'global');
  assert.equal(global().state, 'draining');
  assert.equal(global().active_runs, 1);
  await finishAll(dispatcher, jobs);
  assert.equal(global().state, 'drained');
  assert.equal(global().active_runs, 0);
});

test('a durable resume requests a fresh pass without waiting for the upstream start', { timeout: 5000 }, async (t) => {
  const { jobs, dispatcher, arrived, release, seed } = await setup();
  t.after(release);
  const job = seed(1);
  await dispatcher.changeControl('pause', {}, 'maintenance');

  const resumed = dispatcher.changeControl('resume', {}, 'ready');
  try {
    await Promise.all([resumed, arrived]);
    assert.equal(jobs.meta.control.global.action, 'resume');
    assert.equal(job.status, 'queued');
    assert.ok(dispatcher.currentPass(), 'the resume pass should still be waiting for the POST');
  } finally {
    release();
  }
  await dispatcher.currentPass();
  assert.equal(starts().length, 1);
  assert.equal(job.status, 'running');
});

test('pause, drain and a rejected resume do not request a dispatch pass', async (t) => {
  const { jobs, dispatcher, seed } = await setup({ latchStarts: false });
  const job = seed(1);
  const apiCalls = ctx.calls.length;
  const tick = t.mock.method(dispatcher, 'tick');
  const assertNoWake = () => {
    assert.equal(tick.mock.callCount(), 0);
    assert.equal(ctx.calls.length, apiCalls);
    assert.equal(job.status, 'queued');
  };

  await dispatcher.changeControl('pause', {}, 'pause');
  assertNoWake();
  await dispatcher.changeControl('drain', {}, 'drain');
  assertNoWake();

  const write = jobs.write.bind(jobs);
  const failResume = t.mock.method(jobs, 'write', async (now) => {
    if (jobs.meta.control.global.action === 'resume') throw new Error('resume write failed');
    await write(now);
  });
  try {
    await assert.rejects(dispatcher.changeControl('resume', {}, 'resume'), /resume write failed/);
    assert.equal(jobs.meta.control.global.action, 'drain');
    assertNoWake();
  } finally {
    failResume.mock.restore();
  }
});

test('a failed upstream start is logged without rejecting the saved resume', { timeout: 5000 }, async () => {
  const logged = Promise.withResolvers();
  const logger = {
    error(message, detail) {
      if (message === 'starting conversation for owner/hello#1:ai:ready failed:') logged.resolve(detail);
    },
  };
  const { jobs, dispatcher, seed } = await setup({ latchStarts: false, logger });
  seed(1);
  await dispatcher.changeControl('pause', {}, 'maintenance');
  ctx.failStarts = true;

  await dispatcher.changeControl('resume', {}, 'ready');
  assert.equal(jobs.meta.control.global.action, 'resume');
  assert.match(await logged.promise, /503/);
  await dispatcher.currentPass();
  assert.equal(starts().length, 1);
});

test('a rejected background pass is logged and leaves the saved resume in place', { timeout: 5000 }, async (t) => {
  const logged = Promise.withResolvers();
  const release = Promise.withResolvers();
  const logger = {
    error(message, detail) {
      if (message === 'dispatch failed:') logged.resolve(detail);
    },
  };
  const { jobs, dispatcher, seed } = await setup({ latchStarts: false, logger });
  const job = seed(1);
  await dispatcher.changeControl('pause', {}, 'maintenance');
  const poll = t.mock.method(dispatcher.workspace, 'poll', async () => {
    await release.promise;
    throw new Error('workspace poll failed');
  });
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => {
    release.resolve();
    poll.mock.restore();
    process.off('unhandledRejection', onUnhandled);
  });

  await dispatcher.changeControl('resume', {}, 'ready');
  const reloaded = new JobStore(jobs.file);
  await reloaded.load();
  assert.equal(reloaded.meta.control.global.action, 'resume');
  release.resolve();
  assert.equal(await logged.promise, 'workspace poll failed');
  await setImmediate();
  assert.deepEqual(unhandled, []);
  assert.equal(starts().length, 0);
  assert.equal(job.status, 'queued');
});
