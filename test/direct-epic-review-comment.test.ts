// @ts-nocheck -- fixture helpers are deliberately loose; src/ is checked strictly.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { metrics } from '../src/metrics.ts';
import { createApp } from '../src/server/app.ts';
import { DeliveryStore } from '../src/store/deliveries.ts';
import { API, buildEpic, issue, quiet, repo, starts } from './helpers/direct.ts';

const command = '/forgehands review-epic';
async function fixture(t, options = {}) {
  const sha = 'a'.repeat(40);
  const { config, dispatcher, jobs, forgejo } = await buildEpic(
    {
      ['GET ' + API]: { default_branch: 'main' },
      ['GET ' + API + '/branches/main']: { commit: { id: sha } },
      ['GET ' + API + '/issues/10']: issue(10, 'open', { labels: [{ name: 'ai:plan' }] }),
      ['GET ' + API + '/issues/10/dependencies']: [issue(11, 'closed')],
    },
    {
      HUMAN_LOGIN: 'marcel',
      ALLOWED_SENDERS: 'marcel,member',
      COMMENT_RESTARTS: '0',
      PLAN_ANSWER_RESTARTS: '0',
      ...options,
    },
  );
  const store = new DeliveryStore(config.dataFile);
  await store.load();
  const server = createApp(config, store, undefined, quiet, dispatcher);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  let counter = 0;
  const post = async (group = {}) => {
    const {
      login = 'MARCEL',
      sender = 'marcel',
      body = command,
      action = 'created',
      pr = false,
      signed = true,
      delivery = 'epic-' + ++counter,
    } = group;
    const raw = JSON.stringify({
      action,
      repository: { full_name: repo },
      issue: { number: 10, ...(pr ? { pull_request: {} } : {}) },
      sender: { login: sender },
      comment: { id: counter, body, ...(login === null ? {} : { user: { login } }) },
    });
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/webhooks/forgejo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-event': 'issue_comment',
        'x-forgejo-delivery': delivery,
        'x-forgejo-signature': signed ? createHmac('sha256', config.forgejoSecret).update(raw).digest('hex') : 'bad',
      },
      body: raw,
    });
    return { code: res.status, ...(await res.json()) };
  };
  return { post, store, dispatcher, jobs, forgejo };
}

function ignored(reason) {
  const line = metrics
    .render()
    .split('\n')
    .find((row) => row.startsWith('forgehands_comment_ignored_total{reason="' + reason + '"} '));
  return line ? Number(line.split(' ').at(-1)) : 0;
}

test('a signed standalone human command queues exactly one pinned Epic review, even with comment restarts off', async (t) => {
  const { post, store, jobs, dispatcher } = await fixture(t);
  const first = await post({ sender: 'member' });
  assert.equal(first.status, 'queued');
  assert.equal(store.has(repo + ':' + first.delivery_id), true);
  assert.equal((await post({ delivery: first.delivery_id })).status, 'duplicate');
  assert.equal((await post()).status, 'ignored');
  assert.equal(store.records.size, 1);
  assert.equal(jobs.list().length, 1);
  assert.equal(jobs.list()[0].event.epic.head_sha, 'a'.repeat(40));
  await dispatcher.tick();
  assert.equal(starts().length, 1);
});

test('refused signed Epic commands count fixed reasons without marking deliveries', async (t) => {
  const { post, store, jobs, forgejo } = await fixture(t, { ALLOWED_SENDERS: 'member' });
  const a = ignored('epic_review_not_human');
  const b = ignored('epic_review_sender_not_allowed');
  for (const login of ['member', null, 'different-author']) {
    assert.equal((await post({ login })).status, 'ignored');
  }
  assert.equal((await post()).status, 'ignored');
  assert.equal(ignored('epic_review_not_human'), a + 3);
  assert.equal(ignored('epic_review_sender_not_allowed'), b + 1);
  assert.equal(store.records.size, 0);
  assert.deepEqual(jobs.list(), []);
  assert.deepEqual(forgejo.calls, []);
});

test('non-commands, PR comments and bad signatures never enter manual Epic routing', async (t) => {
  const { post, store, jobs, forgejo } = await fixture(t);
  const a = ignored('epic_review_not_human');
  for (const input of [{ body: '> ' + command }, { body: command + ' later' }, { action: 'edited' }, { pr: true }]) {
    assert.equal((await post(input)).status, 'ignored');
  }
  assert.equal((await post({ signed: false })).code, 401);
  assert.equal(ignored('epic_review_not_human'), a);
  assert.equal(store.records.size, 0);
  assert.deepEqual(jobs.list(), []);
  assert.deepEqual(forgejo.calls, []);
});

test('manual Epic dry run does not persist deliveries or jobs or write to the forge', async (t) => {
  const { post, store, jobs, forgejo } = await fixture(t, { DRY_RUN: '1' });
  assert.equal((await post()).status, 'dry_run');
  assert.equal(store.records.size, 0);
  assert.equal(store.inflight.size, 0);
  assert.deepEqual(jobs.list(), []);
  assert.deepEqual(forgejo.wrote(), []);
  assert.deepEqual(starts(), []);
});
