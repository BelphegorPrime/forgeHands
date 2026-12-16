// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// EPIC_MANAGED_REPOS holds Epic closure at both auto-close callbacks: the merge-driven close and the default-branch push.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { createApp } from '#src/server/app.js';
import { DeliveryStore } from '#src/store/deliveries.js';
import { JobStore } from '#src/store/jobs.js';
import {
  API,
  buildBranches,
  ctx,
  env,
  event,
  fakeForgejo,
  goodRoutes,
  prPayload,
  pushPayload,
  quiet,
  repo,
  withMerge,
} from './helpers/direct.ts';

test('the signed approval merges but holds managed Epics at the merge callback', async () => {
  for (const [extra, issueData, ledger, closes] of [
    [{ EPIC_MANAGED_REPOS: repo }, { number: 26, state: 'open', labels: [{ name: 'ai:plan' }] }, false, false],
    [{ EPIC_MANAGED_REPOS: repo }, { __status: 503 }, false, false],
    [{ EPIC_MANAGED_REPOS: repo }, { number: 26, state: 'open', labels: [] }, true, false],
    [{ EPIC_MANAGED_REPOS: repo }, { number: 26, state: 'open', labels: [] }, false, true],
    [{}, { number: 26, state: 'open', labels: [{ name: 'ai:plan' }] }, false, true],
  ]) {
    const forgejo = fakeForgejo(goodRoutes({ ['GET ' + API + '/issues/26']: issueData }));
    const config = loadConfig(env(withMerge(extra)));
    const store = new DeliveryStore(join(ctx.dir, 'deliveries-' + ctx.appCount++ + '.json'));
    await store.load();
    const jobs = new JobStore(join(ctx.dir, 'jobs-' + ctx.appCount++ + '.json'));
    await jobs.load();
    if (ledger) jobs.add({ key: repo + '#26:ai:plan', label: 'ai:plan', event: event('ai:plan', 26), status: 'done' });
    const dispatcher = createDispatcher(config, jobs, forgejo.send, quiet, () => ctx.clock);
    const server = createApp(config, store, undefined, quiet, dispatcher);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const raw = Buffer.from(JSON.stringify(prPayload(['ai:approved'])));
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/webhooks/forgejo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forgejo-event': 'pull_request',
          'x-forgejo-delivery': 'merge-managed-close',
          'x-forgejo-signature': createHmac('sha256', config.forgejoSecret).update(raw).digest('hex'),
        },
        body: raw,
      });
      assert.equal((await response.json()).status, 'merged');
      assert.ok(forgejo.wrote().includes('POST /pulls/34/merge'));
      assert.equal(forgejo.wrote().includes('PATCH /issues/26'), closes);
      assert.equal(
        forgejo.calls.some(({ method, path }) => method === 'GET' && path === API + '/issues/26'),
        Boolean(extra.EPIC_MANAGED_REPOS) && !ledger,
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

test('the signed default-branch push holds managed Epics and still closes the ordinary issue', {
  timeout: 5000,
}, async () => {
  let ordinaryClosed;
  const observed = new Promise((resolve) => {
    ordinaryClosed = resolve;
  });
  const { config, dispatcher, forgejo, jobs } = await buildBranches(
    [],
    {
      ['GET ' + API + '/pulls']: (url) =>
        url.searchParams.get('state') === 'closed'
          ? [53, 54, 55, 57].map((n) => ({
              number: n + 100,
              merged: true,
              head: { ref: 'ai/issue-' + n },
              base: { ref: 'main' },
            }))
          : [],
      ['GET ' + API + '/issues/53']: { number: 53, state: 'open', labels: [{ name: 'ai:plan' }] },
      ['GET ' + API + '/issues/54']: { number: 54, state: 'open', labels: [] },
      ['GET ' + API + '/issues/55']: { __status: 503 },
      ['GET ' + API + '/issues/57']: { number: 57, state: 'open', labels: [] },
      ['PATCH ' + API + '/issues/57']: {},
      ['POST ' + API + '/issues/57/comments']: () => {
        ordinaryClosed();
        return {};
      },
    },
    { EPIC_MANAGED_REPOS: repo },
  );
  jobs.add({ key: repo + '#54:ai:plan', label: 'ai:plan', event: event('ai:plan', 54), status: 'done' });
  const store = new DeliveryStore(config.dataFile);
  await store.load();
  const server = createApp(config, store, undefined, quiet, dispatcher);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const raw = Buffer.from(JSON.stringify(pushPayload()));
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/webhooks/forgejo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-event': 'push',
        'x-forgejo-delivery': 'push-managed-close',
        'x-forgejo-signature': createHmac('sha256', config.forgejoSecret).update(raw).digest('hex'),
      },
      body: raw,
    });
    assert.equal(response.status, 202);
    await Promise.race([
      observed,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('ordinary issue was not closed')), 1000);
        timer.unref();
      }),
    ]);
    assert.deepEqual(forgejo.wrote(), ['PATCH /issues/57', 'POST /issues/57/comments']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a repository in neither hold set still closes its ai:plan issue at the push callback', {
  timeout: 5000,
}, async () => {
  let planClosed;
  const observed = new Promise((resolve) => {
    planClosed = resolve;
  });
  const { config, dispatcher, forgejo } = await buildBranches(
    [],
    {
      ['GET ' + API + '/pulls']: (url) =>
        url.searchParams.get('state') === 'closed'
          ? [
              { number: 153, merged: true, head: { ref: 'ai/issue-53' }, base: { ref: 'main' } },
              { number: 157, merged: true, head: { ref: 'ai/issue-57' }, base: { ref: 'main' } },
            ]
          : [],
      ['GET ' + API + '/issues/53']: { number: 53, state: 'open', labels: [{ name: 'ai:plan' }] },
      ['GET ' + API + '/issues/57']: { number: 57, state: 'open', labels: [] },
      ['PATCH ' + API + '/issues/53']: {},
      ['POST ' + API + '/issues/53/comments']: () => {
        planClosed();
        return {};
      },
      ['PATCH ' + API + '/issues/57']: {},
      ['POST ' + API + '/issues/57/comments']: {},
    },
    {},
  );
  const store = new DeliveryStore(config.dataFile);
  await store.load();
  const server = createApp(config, store, undefined, quiet, dispatcher);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const raw = Buffer.from(JSON.stringify(pushPayload()));
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/webhooks/forgejo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-event': 'push',
        'x-forgejo-delivery': 'push-unmanaged-close',
        'x-forgejo-signature': createHmac('sha256', config.forgejoSecret).update(raw).digest('hex'),
      },
      body: raw,
    });
    assert.equal(response.status, 202);
    await Promise.race([
      observed,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('ai:plan issue was not closed')), 1000);
        timer.unref();
      }),
    ]);
    assert.ok(forgejo.wrote().includes('PATCH /issues/53'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
