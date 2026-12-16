// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// A red CI run that failed on the infrastructure is rerun a bounded number of times, then handed over once.
// The real Forgejo answer of GET /repos/{repo}/commits/{sha}/status carries statuses[].description, which is what the classifier reads
// (checked read-only against the live forge); the fake below answers the same shape. rerunRun is never called against the real forge.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { INFRA_RETRY_LIMIT } from '#src/agent/infra-failure.js';
import { loadConfig } from '#src/config.js';
import { metrics } from '#src/metrics.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import { API, ciEvent, ctx, env, fakeApi, fakeForgejo, quiet, repo, starts, withCi } from './helpers/direct.ts';

const SHA = 'abcdef0123456789';
const TIMEOUT = { context: 'ci/test', status: 'failure', description: 'Has been cancelled: job timed out after 60m' };
const status = (statuses) => ({ state: 'failure', total_count: statuses.length, statuses });
const blocks = () => metrics.counters.get('forgehands_blocks_total{reason="infrastructure"}') ?? 0;

async function setup(statuses, { rerun = true, failRerun = false } = {}) {
  const forge = fakeForgejo({
    ['GET ' + API + '/commits/' + SHA + '/status']: () => status(statuses),
    ['GET ' + API + '/pulls/34']: {
      number: 34,
      state: 'open',
      merged: false,
      head: { ref: 'ai/issue-26', sha: SHA },
      labels: [],
    },
    ['POST ' + API + '/actions/runs/9/rerun']: () => (failRerun ? { __status: 500 } : {}),
    ['POST ' + API + '/issues/34/comments']: {},
    ['GET ' + API + '/labels']: [{ id: 5, name: 'ai:blocked' }],
    ['POST ' + API + '/issues/34/labels']: {},
  });
  const api = fakeApi();
  const send = async (url, request) =>
    String(url).startsWith('https://forge.example/') ? forge.send(url, request) : api(url, request);
  const open = async () => {
    const config = loadConfig(env(withCi()));
    const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
    await jobs.load();
    const dispatcher = createDispatcher(config, jobs, send, quiet, () => ctx.clock);
    if (!rerun) dispatcher.forge.rerunRun = undefined;
    return { jobs, dispatcher };
  };
  return {
    forge,
    open,
    reruns: () => forge.calls.filter((call) => call.path.endsWith('/rerun')),
    handovers: () => forge.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/issues/34/comments')),
  };
}

test('a timed out check is rerun once, starts no round and no job', async () => {
  const world = await setup([TIMEOUT]);
  const { jobs, dispatcher } = await world.open();
  assert.deepEqual(await dispatcher.enqueue(ciEvent('failure')), { status: 'ci_infra' });
  assert.equal(world.reruns().length, 1);
  assert.equal(jobs.list(true).length, 0);
  assert.equal(starts().length, 0);
  assert.equal(world.handovers().length, 0);
  assert.equal(jobs.infraRetries.get(repo + '@' + SHA).retries, 1);
});

test('a check that failed on the code starts a fix round', async () => {
  const world = await setup([{ context: 'ci/test', state: 'failure', description: '3 tests failed' }]);
  const { dispatcher } = await world.open();
  assert.equal((await dispatcher.enqueue(ciEvent('failure'))).status, 'queued');
  assert.equal(world.reruns().length, 0);
});

test('one timeout next to a real failure starts a fix round', async () => {
  const world = await setup([TIMEOUT, { context: 'ci/lint', state: 'failure', description: '3 tests failed' }]);
  const { dispatcher } = await world.open();
  assert.equal((await dispatcher.enqueue(ciEvent('failure'))).status, 'queued');
  assert.equal(world.reruns().length, 0);
});

test('a failed check without a description starts a fix round', async () => {
  const world = await setup([{ context: 'ci/test', state: 'failure' }]);
  const { dispatcher } = await world.open();
  assert.equal((await dispatcher.enqueue(ciEvent('failure'))).status, 'queued');
  assert.equal(world.reruns().length, 0);
});

test('when the reruns are used up the human is called exactly once', async () => {
  const world = await setup([TIMEOUT]);
  const { jobs, dispatcher } = await world.open();
  const before = blocks();
  for (let i = 0; i < INFRA_RETRY_LIMIT; i++)
    assert.deepEqual(await dispatcher.enqueue(ciEvent('failure')), { status: 'ci_infra' });
  assert.equal(world.reruns().length, INFRA_RETRY_LIMIT);
  assert.equal(world.handovers().length, 0);
  assert.deepEqual(await dispatcher.enqueue(ciEvent('failure')), { status: 'ci_infra' });
  assert.equal(world.reruns().length, INFRA_RETRY_LIMIT);
  assert.equal(world.handovers().length, 1);
  assert.equal(blocks(), before + 1);
  assert.match(world.handovers()[0].body.body, /infrastructure/);
  assert.doesNotMatch(world.handovers()[0].body.body, /timed out after 60m/);
  assert.deepEqual(await dispatcher.enqueue(ciEvent('failure')), { status: 'ci_infra' });
  assert.equal(world.handovers().length, 1);
  assert.equal(world.reruns().length, INFRA_RETRY_LIMIT);
  assert.equal(jobs.infraRetries.get(repo + '@' + SHA).handed, true);
  assert.doesNotMatch(JSON.stringify([...jobs.infraRetries.values()]), /timed out/);
  assert.equal(starts().length, 0);
});

test('a forge without rerunRun hands over at once', async () => {
  const world = await setup([TIMEOUT], { rerun: false });
  const { dispatcher } = await world.open();
  const before = blocks();
  assert.deepEqual(await dispatcher.enqueue(ciEvent('failure')), { status: 'ci_infra' });
  assert.equal(world.reruns().length, 0);
  assert.equal(world.handovers().length, 1);
  assert.equal(blocks(), before + 1);
});

test('a rerun the forge refuses hands over', async () => {
  const world = await setup([TIMEOUT], { failRerun: true });
  const { dispatcher } = await world.open();
  assert.deepEqual(await dispatcher.enqueue(ciEvent('failure')), { status: 'ci_infra' });
  assert.equal(world.handovers().length, 1);
});

test('the retry count survives a new dispatcher on the same ledger', async () => {
  const world = await setup([TIMEOUT]);
  const first = await world.open();
  await first.dispatcher.enqueue(ciEvent('failure'));
  await first.dispatcher.enqueue(ciEvent('failure'));
  const second = await world.open();
  assert.equal(second.jobs.infraRetries.get(repo + '@' + SHA).retries, 2);
  for (let i = 2; i < INFRA_RETRY_LIMIT; i++) await second.dispatcher.enqueue(ciEvent('failure'));
  assert.equal(world.reruns().length, INFRA_RETRY_LIMIT);
  assert.equal(world.handovers().length, 0);
  await second.dispatcher.enqueue(ciEvent('failure'));
  assert.equal(world.handovers().length, 1);
});
