// @ts-nocheck -- shares the deliberately loose direct-mode fixtures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { createApp } from '../src/server/app.ts';
import { DeliveryStore } from '../src/store/deliveries.ts';
import { signPayload } from '../src/webhook/security.ts';
import { build, ctx, env, quiet, repo } from './helpers/direct.ts';

const command = '/forgehands release';
const options = {
  HUMAN_LOGIN: 'marcel',
  RELEASE_ALLOWED_SENDERS: 'release-operator',
  ALLOWED_SENDERS: 'marcel,release-operator,member',
  RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
  ALLOWED_REPOS: repo + ',owner/unconfigured',
  COMMENT_RESTARTS: '1',
};

async function fixture(t, overrides = {}) {
  const { config, dispatcher, jobs } = await build({ ...options, ...overrides });
  const start = async () => {
    const store = new DeliveryStore(config.dataFile);
    await store.load();
    const server = createApp(config, store, async () => assert.fail('unexpected forge transport'), quiet, dispatcher);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const post = async ({
      event = 'issue_comment',
      action = 'created',
      state = 'open',
      repository = repo,
      text = command,
      author = 'release-operator',
      sender = 'release-operator',
      commentId = 51,
      marker = {},
      delivery = 'native-comment-1',
      signed = true,
    } = {}) => {
      const body = Buffer.from(
        JSON.stringify({
          action,
          repository: { full_name: repository },
          issue: { number: 12, state, ...marker },
          sender: { login: sender },
          comment: { id: commentId, body: text, ...(author === null ? {} : { user: { login: author } }) },
        }),
      );
      const res = await fetch('http://127.0.0.1:' + server.address().port + '/webhooks/forgejo', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forgejo-event': event,
          'x-forgejo-delivery': delivery,
          'x-forgejo-signature': signed ? signPayload(config.forgejoSecret, body) : 'invalid',
        },
        body,
      });
      return { code: res.status, ...(await res.json()) };
    };
    return { store, post };
  };
  return { start, jobs };
}

test('the Forgejo release command is off by default and does not fall into issue restart', async (t) => {
  const { start, jobs } = await fixture(t);
  const { post, store } = await start();
  assert.deepEqual(await post({ author: 'marcel', sender: 'marcel' }), { code: 202, status: 'ignored' });
  assert.equal(store.records.size, 0);
  assert.deepEqual(jobs.list(), []);
  assert.deepEqual(ctx.calls, []);
});

test('authorized native comments record one receipt across restart and never queue work', async (t) => {
  const { start, jobs } = await fixture(t, { FORGEJO_RELEASE_COMMAND_RECORD: '1' });
  const { post, store } = await start();
  assert.deepEqual(await post(), { code: 202, status: 'recorded', delivery_id: 'native-comment-1' });
  assert.equal(store.records.size, 1);
  const restarted = await start();
  assert.deepEqual(await restarted.post({ delivery: 'new-delivery' }), {
    code: 200,
    status: 'duplicate',
    delivery_id: 'new-delivery',
  });
  assert.equal(restarted.store.records.size, 1);
  assert.deepEqual(jobs.list(), []);
  assert.deepEqual(ctx.calls, []);
});

test('only signed exact new open issue comments from an allowed author can record a receipt', async (t) => {
  const { start, jobs } = await fixture(t, {
    FORGEJO_RELEASE_COMMAND_RECORD: '1',
    ALLOWED_SENDERS: 'marcel,release-operator,member',
    RELEASE_ALLOWED_SENDERS: 'release-operator,excluded',
  });
  const { post, store } = await start();
  assert.equal((await post({ signed: false })).code, 401);
  for (const input of [
    { author: null },
    { author: 'member', sender: 'member' },
    { author: 'excluded', sender: 'excluded' },
    { sender: 'marcel' },
    { action: 'edited' },
    { state: 'closed' },
    { marker: { pull_request: {} } },
    { event: 'issues', action: 'label_updated' },
    { repository: 'owner/unconfigured' },
    { repository: 'owner/not-allowed' },
    { commentId: 0 },
    { text: ' ' + command },
  ]) {
    assert.deepEqual(await post(input), { code: 202, status: 'ignored' });
  }
  assert.equal(store.records.size, 0);
  assert.deepEqual(jobs.list(), []);
  assert.deepEqual(ctx.calls, []);
});

test('dry-run does not persist the receipt or create jobs', async (t) => {
  const { start, jobs } = await fixture(t, { FORGEJO_RELEASE_COMMAND_RECORD: '1', DRY_RUN: '1' });
  const { post, store } = await start();
  assert.equal((await post()).status, 'dry_run');
  assert.equal(store.records.size, 0);
  assert.deepEqual(jobs.list(), []);
  assert.deepEqual(ctx.calls, []);
});

test('recording is a strict opt-in limited to Forgejo direct mode and a configured repository and author', () => {
  assert.equal(loadConfig(env(options)).releaseCommandRecord, false);
  assert.throws(() => loadConfig(env({ ...options, FORGEJO_RELEASE_COMMAND_RECORD: 'true' })), /must be 1 or 0/);
  const enabled = { ...options, FORGEJO_RELEASE_COMMAND_RECORD: '1' };
  assert.throws(() => loadConfig(env({ ...enabled, FORGE: 'gitea' })), /needs Forgejo direct mode/);
  assert.throws(() => loadConfig(env({ ...enabled, OPENHANDS_API_URL: '' })), /needs Forgejo direct mode/);
  assert.throws(
    () => loadConfig(env({ ...enabled, RELEASE_REPOS: '' })),
    /needs an authorized sender and a repository/,
  );
  assert.throws(
    () => loadConfig(env({ ...enabled, HUMAN_LOGIN: '', RELEASE_ALLOWED_SENDERS: '' })),
    /needs an authorized sender and a repository/,
  );
});
