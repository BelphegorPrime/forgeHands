// @ts-nocheck -- shares the deliberately loose direct-mode fixtures.
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { createApp } from '../src/server/app.ts';
import { DeliveryStore } from '../src/store/deliveries.ts';
import { signPayload } from '../src/webhook/security.ts';
import { WORKER, build, ctx, env, event, quiet, repo } from './helpers/direct.ts';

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
      createdAt,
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
          comment: {
            id: commentId,
            body: text,
            created_at: createdAt,
            ...(author === null ? {} : { user: { login: author } }),
          },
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
  return { start, jobs, dispatcher, directory: config.dataFile + '.release-holds' };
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

const observation = { FORGEJO_RELEASE_COMMAND_RECORD: '1' };

function holdOptions(now = Date.now()) {
  return {
    ...observation,
    FORGEJO_RELEASE_HOLD_FROM: new Date(now - 60_000).toISOString(),
  };
}

test('an opted-in fresh comment holds one immutable intent per repo, never a scheduler job', async (t) => {
  const options = holdOptions();
  const { start, jobs, dispatcher, directory } = await fixture(t, options);
  await mkdir(directory, { mode: 0o700 });
  const { post, store } = await start();
  const createdAt = new Date(Date.now() - 3_000).toISOString();
  assert.equal((await post({ createdAt })).status, 'held');
  const [entry] = await readdir(directory);
  assert.match(entry, /^[0-9a-f]{64}\.json$/);
  const bytes = await readFile(join(directory, entry), 'utf8');
  assert.deepEqual(JSON.parse(bytes), {
    version: 1,
    kind: 'forgejo-comment-release-hold',
    status: 'held',
    repository: repo.toLowerCase(),
    issue: 12,
    commentId: 51,
    author: 'release-operator',
    createdAt: Date.parse(createdAt),
  });
  assert.equal(store.records.size, 0);
  await dispatcher.tick();
  assert.deepEqual(jobs.list(), []);
  assert.deepEqual(ctx.calls, []);

  const afterRestart = await fixture(t, options);
  const restarted = await afterRestart.start();
  assert.equal(
    (await restarted.post({ createdAt, repository: repo.toUpperCase(), delivery: 'new-id' })).status,
    'already_held',
  );
  assert.equal((await restarted.post({ createdAt, commentId: 98 })).code, 409);
  assert.deepEqual(await readdir(directory), [entry]);
  assert.equal(await readFile(join(directory, entry), 'utf8'), bytes);
  await afterRestart.dispatcher.tick();
  assert.deepEqual(afterRestart.jobs.list(), []);
  assert.deepEqual(ctx.calls, []);

  const afterConfigChange = await fixture(t, {
    ...observation,
    LABEL_ROUTES: JSON.stringify({ 'ai:other': { profile: '11111111-1111-4111-8111-111111111111' } }),
  });
  await afterConfigChange.dispatcher.tick();
  assert.deepEqual(afterConfigChange.jobs.list(), []);
  assert.equal(await readFile(join(directory, entry), 'utf8'), bytes);
  assert.deepEqual(ctx.calls, []);
});

test('an isolated handoff can stage one held job without treating a signed comment as native label evidence', async (t) => {
  const label = 'ai:release';
  const config = {
    ...holdOptions(),
    LABEL_ROUTES: JSON.stringify({ [label]: { profile: WORKER, tier: 'free', on: 'release' } }),
  };
  const createdAt = new Date(Date.now() - 3_000).toISOString();

  async function connect() {
    const { start, jobs, dispatcher, directory } = await fixture(t, config);
    const { post } = await start();
    return {
      jobs,
      dispatcher,
      directory,
      async stage(input = {}) {
        const response = await post({ createdAt, ...input });
        if (response.status !== 'held') return response;
        // Test-only handoff. The real webhook stops at the intent file. Do not
        // manufacture native label evidence or give the staged job authorization.
        const [slot] = await readdir(directory);
        const intent = JSON.parse(await readFile(join(directory, slot), 'utf8'));
        assert.equal(intent.kind, 'forgejo-comment-release-hold');
        assert.equal(intent.status, 'held');
        const ticket = event(label, intent.issue, {
          type: 'issue.release-hold-preview',
          sender: { login: intent.author },
        });
        jobs.add({
          key: intent.repository + '#' + intent.issue + ':' + label,
          label,
          event: ticket,
          status: 'queued',
          created: ctx.clock,
        });
        await jobs.persist(ctx.clock);
        return response;
      },
    };
  }

  const original = await connect();
  await mkdir(original.directory, { mode: 0o700 });
  assert.equal((await original.stage({ signed: false })).code, 401);
  assert.deepEqual(original.jobs.list(), []);
  assert.equal((await original.stage()).status, 'held');

  const restored = await connect();
  const [job] = restored.jobs.list();
  assert.ok(job);
  assert.equal(job.key, repo + '#12:' + label);
  assert.equal(job.event.sender.login, 'release-operator');
  assert.equal(job.releaseAuthorization, undefined);
  const before = structuredClone(job);
  assert.equal((await restored.stage({ delivery: 'new-delivery' })).status, 'already_held');
  assert.equal((await restored.stage({ commentId: 52 })).status, 'repository_has_hold');
  ctx.clock += 60_000;
  await restored.dispatcher.tick();
  assert.deepEqual(restored.jobs.list(), [before]);
  assert.deepEqual(ctx.calls, []);
});

test('hold mode rejects stale or invalid comments and never promotes earlier observation receipts', async (t) => {
  const now = Date.now();
  const old = await fixture(t, observation);
  const { post: observe } = await old.start();
  const stamped = new Date(now - 3_000).toISOString();
  assert.equal((await observe({ createdAt: stamped })).status, 'recorded');
  const held = await fixture(t, holdOptions(now));
  await mkdir(held.directory, { mode: 0o700 });
  const { post } = await held.start();
  assert.equal((await post({ createdAt: stamped, delivery: 'different' })).status, 'duplicate');
  for (const createdAt of [
    undefined,
    'not a timestamp',
    '2026-02-31T12:00:00Z',
    new Date(now - 60_000).toISOString(),
    new Date(now + 60_000).toISOString(),
  ]) {
    assert.equal((await post({ createdAt, commentId: 52 })).status, 'ignored');
  }
  assert.equal((await post({ signed: false, createdAt: stamped, commentId: 52 })).code, 401);
  assert.equal((await post({ action: 'edited', createdAt: stamped, commentId: 52 })).status, 'ignored');
  assert.deepEqual(await readdir(held.directory), []);

  const dry = await fixture(t, { ...holdOptions(now), DRY_RUN: '1' });
  assert.equal((await (await dry.start()).post({ createdAt: stamped, commentId: 52 })).status, 'dry_run');
  assert.deepEqual(await readdir(held.directory), []);
  assert.deepEqual(ctx.calls, []);
});

test('unavailable hold storage fails closed and never records a receipt as fallback', async (t) => {
  const { start, jobs, directory } = await fixture(t, holdOptions());
  const { post, store } = await start();
  assert.equal((await post({ createdAt: new Date(Date.now() - 1_000).toISOString() })).code, 503);
  assert.equal(store.records.size, 0);
  assert.deepEqual(jobs.list(), []);
  await assert.rejects(readdir(directory), { code: 'ENOENT' });
});

test('hold opt-in requires an explicit valid cutoff with observation already enabled', () => {
  assert.equal(loadConfig(env(options)).releaseHoldFrom, null);
  const cutoff = holdOptions().FORGEJO_RELEASE_HOLD_FROM;
  assert.throws(() => loadConfig(env({ ...options, FORGEJO_RELEASE_HOLD_FROM: cutoff })), /FORGEJO_RELEASE_HOLD_FROM/);
  assert.throws(
    () => loadConfig(env({ ...options, ...observation, FORGEJO_RELEASE_HOLD_FROM: '2026-02-31T00:00:00Z' })),
    /FORGEJO_RELEASE_HOLD_FROM/,
  );
  assert.equal(loadConfig(env({ ...options, ...holdOptions() })).releaseCommandRecord, true);
});

test('freshness is independent of the cutoff and simultaneous comments compete for one slot', async (t) => {
  const now = Date.now();
  const { start, jobs, directory } = await fixture(t, {
    ...observation,
    FORGEJO_RELEASE_HOLD_FROM: new Date(now - 3_600_000).toISOString(),
  });
  await mkdir(directory, { mode: 0o700 });
  const { post } = await start();
  assert.equal((await post({ createdAt: new Date(now - 360_000).toISOString() })).status, 'ignored');
  const createdAt = new Date(now - 1_000).toISOString();
  const results = await Promise.all([post({ createdAt, commentId: 60 }), post({ createdAt, commentId: 61 })]);
  assert.deepEqual(results.map((result) => result.code).sort(), [202, 409]);
  assert.equal((await readdir(directory)).length, 1);
  assert.deepEqual(jobs.list(), []);
  assert.deepEqual(ctx.calls, []);
});

test('only a new signed human hotfix comment can hold the exact requested base across restart', async (t) => {
  const cutoff = new Date(Date.now() - 20_000).toISOString();
  const createdAt = new Date(Date.now() - 1_000).toISOString();
  const { start, jobs, directory } = await fixture(t, { FORGEJO_HOTFIX_HOLD_FROM: cutoff });
  const hotfixDirectory = directory.replace(/\.release-holds$/, '.hotfix-holds');
  await mkdir(hotfixDirectory, { mode: 0o700 });
  const { post } = await start();
  const text = '/forgehands hotfix release/1.2';
  const base = { author: 'marcel', sender: 'marcel', createdAt, text, marker: { body: 'Base: master' } };
  for (const change of [
    { author: 'release-operator', sender: 'release-operator' },
    { sender: 'member' },
    { createdAt: cutoff },
    { action: 'edited' },
    { repository: 'owner/unconfigured' },
    { text: '/forgehands hotfix master' },
    { text: '/forgehands hotfix v1.2.3-rc.1' },
    { marker: { pull_request: {} } },
  ])
    assert.equal((await post({ ...base, ...change })).status, 'ignored');
  assert.equal((await post({ ...base, signed: false })).code, 401);
  assert.deepEqual(await readdir(hotfixDirectory), []);
  assert.equal((await post(base)).status, 'held');
  const restarted = await start();
  assert.equal((await restarted.post({ ...base, delivery: 'new-delivery' })).status, 'already_held');
  assert.equal((await restarted.post({ ...base, text: '/forgehands hotfix release/2.0' })).code, 409);
  const [file] = await readdir(hotfixDirectory);
  const saved = JSON.parse(await readFile(join(hotfixDirectory, file), 'utf8'));
  assert.equal(saved.base, 'release/1.2');
  assert.equal(saved.kind, 'forgejo-comment-hotfix-hold');
  assert.deepEqual(jobs.list(), []);
  assert.deepEqual(ctx.calls, []);
});

test('the hotfix command is disabled by default and dry-run never stores a hotfix intent', async (t) => {
  const cutoff = new Date(Date.now() - 20_000).toISOString();
  const createdAt = new Date(Date.now() - 1_000).toISOString();
  const input = {
    createdAt,
    author: 'marcel',
    sender: 'marcel',
    text: '/forgehands hotfix v1.2.3',
  };
  const disabled = await fixture(t);
  const dry = await fixture(t, { FORGEJO_HOTFIX_HOLD_FROM: cutoff, DRY_RUN: '1' });
  assert.equal((await (await disabled.start()).post(input)).status, 'ignored');
  assert.equal((await (await dry.start()).post(input)).status, 'dry_run');
  assert.deepEqual(disabled.jobs.list(), []);
  assert.deepEqual(dry.jobs.list(), []);
});
