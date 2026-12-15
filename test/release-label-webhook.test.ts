// @ts-nocheck -- shares the deliberately loose HTTP/dispatcher fixture.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createApp } from '../src/server/app.ts';
import { DeliveryStore } from '../src/store/deliveries.ts';
import { signPayload } from '../src/webhook/security.ts';
import { build, quiet, repo, starts, WORKER } from './helpers/direct.ts';

const release = 'ai:release';
const ordinary = 'ai:ready';
const settings = {
  LABEL_ROUTES: JSON.stringify({
    [ordinary]: { profile: WORKER, tier: 'free' },
    [release]: { profile: WORKER, tier: 'strong', on: 'release' },
  }),
  RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
  ALLOWED_REPOS: repo + ',owner/unconfigured',
  HUMAN_LOGIN: 'marcel',
  RELEASE_ALLOWED_SENDERS: 'release-operator',
  ALLOWED_SENDERS: 'marcel',
};

async function fixture(t, options = {}) {
  const calls = [];
  const { config, dispatcher, jobs } = await build({ ...settings, ...options });
  dispatcher.forge.labelsOf = async () => [
    { id: 26, name: release },
    { id: 27, name: 'unrelated' },
  ];
  dispatcher.forge.removeLabel = async (...args) => {
    const receipts = JSON.parse(await readFile(config.dataFile, 'utf8'));
    assert.ok(receipts[repo + ':denial'], 'receipt survives a restart before the first write');
    calls.push(['removeLabel', ...args]);
  };
  dispatcher.forge.addComment = async (...args) => calls.push(['addComment', ...args]);
  const start = async () => {
    const store = new DeliveryStore(config.dataFile);
    await store.load();
    const bridge = createApp(config, store, undefined, quiet, dispatcher);
    await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
    const close = async () => new Promise((resolve) => (bridge.listening ? bridge.close(resolve) : resolve()));
    t.after(close);
    const send = async ({
      id = 'native-add',
      action = 'labeled',
      actor = 'marcel',
      number = 850,
      label = release,
      labels = [release],
      repository = repo,
      signed = true,
      nativeMarker = undefined,
      event = 'issues',
      previous = [],
    } = {}) => {
      const gitlab = config.forge === 'gitlab';
      const snapshot = (entries) => entries.map((title) => ({ title }));
      const body = Buffer.from(
        JSON.stringify(
          gitlab
            ? {
                object_kind: 'issue',
                event_type: 'issue',
                user: { username: actor },
                project: { path_with_namespace: repository, default_branch: 'main' },
                object_attributes: { iid: number, title: 'Release', state: 'opened', action, type: 'Issue' },
                labels: snapshot(labels),
                changes: { labels: { previous: snapshot(previous), current: snapshot(labels) } },
              }
            : {
                action,
                issue: { number, title: 'Release', labels: labels.map((name) => ({ name })) },
                label: { name: label },
                sender: { login: actor },
                repository: { full_name: repository, default_branch: 'main' },
                native_label_added: nativeMarker,
              },
        ),
      );
      const response = await fetch('http://127.0.0.1:' + bridge.address().port + '/webhooks/' + config.forge, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(gitlab
            ? {
                'idempotency-key': id,
                'x-gitlab-event': 'Issue Hook',
                'x-gitlab-token': signed ? config.forgejoSecret : 'invalid',
              }
            : {
                'x-forgejo-event': event,
                'x-forgejo-delivery': id,
                'x-forgejo-signature': signed ? signPayload(config.forgejoSecret, body) : 'invalid',
              }),
        },
        body,
      });
      return { code: response.status, ...(await response.json()) };
    };
    return { send, close, store };
  };
  return { start, calls, jobs, dispatcher };
}

test('signed exact release addition is persisted but never starts a worker from HTTP', async (t) => {
  const { start, calls, jobs } = await fixture(t);
  const first = await start();
  assert.equal((await first.send({ signed: false })).code, 401);
  assert.equal((await first.send({ actor: 'Marcel' })).status, 'queued');
  assert.deepEqual(
    jobs.list().map((job) => job.releaseAuthorization),
    [{ repository: repo, issue: 850, label: release, login: 'marcel', deliveryId: 'native-add' }],
  );
  assert.equal(jobs.list()[0].event.native_label_added, undefined);
  assert.deepEqual(starts(), []);
  assert.deepEqual(calls, []);
  await first.close();
  assert.equal((await (await start()).send()).status, 'duplicate');
  assert.equal(jobs.list().length, 1);
});

test('release denial precedes the ordinary sender gate and is safe on replay across restart', async (t) => {
  const { start, calls, jobs } = await fixture(t);
  const first = await start();
  const response = await first.send({ id: 'denial', actor: 'release-operator' });
  assert.equal(response.status, 'release_denied', 'actor is in the release list but not in ALLOWED_SENDERS');
  assert.deepEqual(calls[0], ['removeLabel', repo, 850, { id: 26, name: release }, 'issue']);
  assert.equal(calls[1][0], 'addComment');
  assert.match(calls[1][3], /not authorized/);
  await first.close();
  assert.equal((await (await start()).send({ id: 'denial', actor: 'release-operator' })).status, 'duplicate');
  assert.equal(calls.length, 2);
  assert.deepEqual(jobs.list(), []);
  assert.deepEqual(starts(), []);
});

test('snapshot, synthetic marker, pre-existing label and unconfigured repo give no release authorization', async (t) => {
  const { start, calls, jobs } = await fixture(t);
  const { send } = await start();
  for (const payload of [
    { action: 'label_updated' },
    { action: 'label_updated', event: 'issue_label', nativeMarker: release },
    { action: 'opened', nativeMarker: release },
    { label: 'unrelated', labels: [release, 'unrelated'], nativeMarker: release },
    { repository: 'owner/outside-allowlist' },
  ]) {
    assert.equal((await send(payload)).status, 'ignored');
  }
  assert.equal((await send({ repository: 'owner/unconfigured' })).status, 'release_ignored');
  assert.equal((await send({ actor: { fake: 1 } })).status, 'release_not_confirmed');
  assert.deepEqual(calls, []);
  assert.deepEqual(jobs.list(), []);
  assert.equal((await send({ id: 'plain-open', action: 'opened', labels: [release, ordinary] })).status, 'queued');
  assert.deepEqual(
    jobs.list().map(({ label }) => label),
    [ordinary],
  );
});

test('GitLab authenticates exact one-addition snapshots and ignores ambiguous additions', async (t) => {
  const { start, calls, jobs } = await fixture(t, { FORGE: 'gitlab' });
  const { send } = await start();
  assert.equal((await send({ action: 'update', signed: false })).code, 401);
  assert.equal((await send({ action: 'update', labels: [release, 'unrelated'] })).status, 'ignored');
  assert.equal((await send({ action: 'update', previous: [release] })).status, 'ignored');
  assert.equal((await send({ action: 'update' })).status, 'queued');
  assert.deepEqual(
    jobs.list().map(({ releaseAuthorization }) => releaseAuthorization?.label),
    [release],
  );
  assert.deepEqual(calls, []);
  assert.deepEqual(starts(), []);
});

test('a dry release denial creates no job and never writes to the forge', async (t) => {
  const { start, calls, jobs } = await fixture(t, { DRY_RUN: '1' });
  const { send } = await start();
  assert.equal((await send({ actor: 'outside' })).status, 'dry_run');
  assert.deepEqual(calls, []);
  assert.deepEqual(jobs.list(), []);
});

test('if the delivery receipt cannot be saved, denial has no forge side effects', async (t) => {
  const { start, calls, jobs } = await fixture(t);
  const { send, store } = await start();
  store.mark = async () => {
    throw new Error('test storage failure');
  };
  assert.deepEqual(await send({ id: 'denial', actor: 'outside' }), { code: 500, error: 'enqueue_failed' });
  assert.deepEqual(calls, []);
  assert.deepEqual(jobs.list(), []);
});
