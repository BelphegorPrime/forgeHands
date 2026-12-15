// @ts-nocheck -- shares the deliberately loose direct-mode fixtures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { DeliveryStore } from '../src/store/deliveries.ts';
import { signPayload } from '../src/webhook/security.ts';
import { build, quiet, repo } from './helpers/direct.ts';

const sha = 'a'.repeat(40);

async function fixture(t) {
  const calls = [];
  const transport = async (url) => {
    calls.push(String(url));
    throw new Error('the ticket path must not reach the forge without a ticket');
  };
  const { config, dispatcher } = await build({
    HUMAN_LOGIN: 'marcel',
    RELEASE_ALLOWED_SENDERS: 'release-operator',
    RELEASE_REPOS: JSON.stringify({ [repo]: { required_checks: ['ci'] } }),
    ALLOWED_REPOS: repo,
    RELEASE_TICKETS: '1',
  });
  const store = new DeliveryStore(config.dataFile);
  await store.load();
  const server = createApp(config, store, transport, quiet, dispatcher);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const post = async (payload, delivery = 'delivery-1') => {
    const body = Buffer.from(JSON.stringify(payload));
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/webhooks/forgejo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-event': 'pull_request',
        'x-forgejo-delivery': delivery,
        'x-forgejo-signature': signPayload(config.forgejoSecret, body),
      },
      body,
    });
    return { code: res.status, ...(await res.json()) };
  };
  return { post, calls };
}

function merged({ labels = ['release'], merger = 'release-operator', merged = true, action = 'closed' } = {}) {
  return {
    action,
    repository: { full_name: repo },
    pull_request: {
      number: 7,
      merged,
      merge_commit_sha: sha,
      base: { ref: 'master' },
      labels: labels.map((name) => ({ name })),
      body: 'Closes #3',
    },
    sender: { login: merger },
  };
}

test('a merged pull request without a ticket label is ignored without any forge call', async (t) => {
  const { post, calls } = await fixture(t);
  assert.deepEqual(await post(merged({ labels: ['bug'] })), {
    code: 202,
    status: 'ignored',
    reason: 'no_ticket_label',
    delivery_id: 'delivery-1',
  });
  assert.deepEqual(calls, []);
});

test('a ticket merge by an unauthorized sender is ignored without any forge call', async (t) => {
  const { post, calls } = await fixture(t);
  const result = await post(merged({ merger: 'mallory' }), 'delivery-2');
  assert.equal(result.status, 'ignored');
  assert.equal(result.reason, 'merger_not_authorized');
  assert.deepEqual(calls, []);
});

test('a pull request closed without a merge does not start a ticket release', async (t) => {
  const { post, calls } = await fixture(t);
  const result = await post(merged({ merged: false }), 'delivery-3');
  assert.equal(result.status, 'ignored');
  assert.deepEqual(calls, []);
});
