// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { loadConfig } from '../src/config.ts';
import { JobStore } from '../src/store/jobs.ts';
import { ctx, env, event, fakeApi, quiet, starts } from './helpers/direct.ts';

async function setup() {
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
    if (request.method === 'POST' && path.startsWith('/api/conversations')) {
      arrive();
      await latch;
    }
    return base(url, request);
  };
  const dispatcher = new Dispatcher(config, jobs, api, quiet, () => ctx.clock);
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
