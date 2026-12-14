// @ts-nocheck -- shares the deliberately loose direct-mode fixtures.
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildPrompt } from '../src/agent/prompt.ts';
import { loadConfig } from '../src/config.ts';
import { createForge, createTransport } from '../src/forge/index.ts';
import { RELEASE_PLAN_AGENT_LABEL } from '../src/release/plan-agent.ts';
import { releasePlanReviewMarker } from '../src/release/plan-completion.ts';
import { saveReleasePlanProposal } from '../src/release/plan-proposal-store.ts';
import { parseReleasePlanRequest } from '../src/release/plan-request.ts';
import { parseReleaseRequest } from '../src/release/request.ts';
import { createApp } from '../src/server/app.ts';
import { DeliveryStore } from '../src/store/deliveries.ts';
import { JobStore } from '../src/store/jobs.ts';
import { signPayload } from '../src/webhook/security.ts';
import { build, ctx, env, event, quiet, repo, WORKER, withEpic } from './helpers/direct.ts';

const command = '/forgehands release';
const options = {
  HUMAN_LOGIN: 'marcel',
  RELEASE_ALLOWED_SENDERS: 'release-operator',
  ALLOWED_SENDERS: 'marcel,release-operator,member',
  RELEASE_REPOS: JSON.stringify({ [repo]: {} }),
  ALLOWED_REPOS: repo + ',owner/unconfigured',
  COMMENT_RESTARTS: '1',
};

async function fixture(t, overrides = {}, transport = async () => assert.fail('unexpected forge transport')) {
  const { config, dispatcher, jobs } = await build({ ...options, ...overrides });
  const start = async () => {
    const store = new DeliveryStore(config.dataFile);
    await store.load();
    const server = createApp(config, store, transport, quiet, dispatcher);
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
  return {
    start,
    jobs,
    dispatcher,
    config,
    directory: config.dataFile + '.release-holds',
    planDirectory: config.dataFile + '.release-plans',
  };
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

test('a fresh signed release comment dispatches the proposal workflow once across restart without queuing an agent', async (t) => {
  const calls = [];
  const { start, jobs } = await fixture(
    t,
    { ...observation, FORGEJO_RELEASE_PROPOSAL_FROM: new Date(Date.now() - 60_000).toISOString() },
    async (url, init) => {
      const { pathname } = new URL(url);
      calls.push({ pathname, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
      if (init.method === 'GET') return Response.json({ default_branch: 'master' });
      return new Response(null, { status: 204 });
    },
  );
  const first = await start();
  const createdAt = new Date(Date.now() - 2_000).toISOString();
  assert.equal((await first.post({ createdAt, signed: false })).code, 401);
  assert.equal((await first.post({ createdAt: new Date(Date.now() - 70_000).toISOString() })).status, 'ignored');
  assert.equal((await first.post({ createdAt, author: 'member', sender: 'member' })).status, 'ignored');
  assert.deepEqual(calls, []);
  assert.equal((await first.post({ createdAt })).status, 'proposal_dispatched');
  const restarted = await start();
  assert.equal((await restarted.post({ createdAt, delivery: 'new-envelope' })).status, 'duplicate');
  assert.deepEqual(calls, [
    { pathname: '/api/v1/repos/' + repo, method: 'GET', body: undefined },
    {
      pathname: '/api/v1/repos/' + repo + '/actions/workflows/rc-proposal.yaml/dispatches',
      method: 'POST',
      body: {
        ref: 'master',
        inputs: { issue: '12', comment_id: '51', requested_by: 'release-operator', requested_at: createdAt },
      },
    },
  ]);
  assert.deepEqual(jobs.list(), []);
});

test('an uncertain proposal dispatch requires operator reconciliation instead of silent replay', async (t) => {
  let writes = 0;
  const { start } = await fixture(
    t,
    { ...observation, FORGEJO_RELEASE_PROPOSAL_FROM: new Date(Date.now() - 60_000).toISOString() },
    async (_url, init) => {
      if (init.method === 'GET') return Response.json({ default_branch: 'master' });
      writes++;
      throw new Error('test connection lost');
    },
  );
  const createdAt = new Date(Date.now() - 1_000).toISOString();
  assert.deepEqual(await (await start()).post({ createdAt }), {
    code: 503,
    error: 'release_proposal_dispatch_unconfirmed',
  });
  assert.equal((await (await start()).post({ createdAt, delivery: 'new-envelope' })).status, 'duplicate');
  assert.equal(writes, 1);
});

test('signed release-plan comments bind one authoritative request across restarts without creating jobs', async (t) => {
  const cutoff = new Date(Date.now() - 60_000).toISOString();
  const createdAt = new Date().toISOString();
  const text = '/forgehands plan propose';
  let reads = 0;
  let theme = 'Queue ergonomics';
  const { start, jobs, planDirectory } = await fixture(t, { FORGEJO_RELEASE_PLAN_FROM: cutoff }, async (url, init) => {
    assert.equal(init?.method, 'GET');
    assert.match(new URL(url).pathname, /\/issues\/12$/);
    reads++;
    return Response.json({
      number: 12,
      state: 'open',
      body: ['Version: 1.1.0', 'Theme: ' + theme, 'Max features: 3', 'Off limits: API removal', 'Breaking: no'].join(
        '\n',
      ),
    });
  });
  await mkdir(planDirectory, { mode: 0o700 });
  const first = await start();
  for (const invalid of [
    { createdAt: cutoff },
    { createdAt, action: 'edited' },
    { createdAt, author: 'member', sender: 'member' },
    { createdAt, marker: { pull_request: {} } },
    { createdAt, text: '/forgehands plan select bad' },
  ])
    assert.deepEqual(await first.post({ text, ...invalid }), { code: 202, status: 'ignored' });
  assert.equal((await first.post({ text, createdAt, signed: false })).code, 401);
  assert.equal(reads, 0);
  assert.deepEqual(await first.post({ text, createdAt }), { code: 202, status: 'recorded' });
  const next = await start();
  assert.deepEqual(await next.post({ text, createdAt, delivery: 'new-header' }), { code: 200, status: 'duplicate' });
  theme = 'Edited plan';
  assert.deepEqual(await next.post({ text, createdAt, commentId: 52 }), { code: 409, status: 'request_already_bound' });
  const slots = await readdir(planDirectory);
  assert.equal(slots.length, 1);
  const saved = JSON.parse(await readFile(join(planDirectory, slots[0]), 'utf8'));
  assert.equal(saved.plan.theme, 'Queue ergonomics');
  assert.equal(saved.commentId, 51);
  assert.equal(reads, 3);
  assert.deepEqual(jobs.list(), []);
  assert.deepEqual(ctx.calls, []);
});

test('release-plan intake has no side effects without a separate opted-in cutoff', async (t) => {
  const disabled = await fixture(t, { FORGEJO_RELEASE_COMMAND_RECORD: '1' });
  assert.deepEqual(await (await disabled.start()).post({ text: '/forgehands plan propose' }), {
    code: 202,
    status: 'ignored',
  });
  assert.throws(() => loadConfig(env({ ...options, FORGEJO_RELEASE_PLAN_FROM: 'invalid' })), /RFC3339 cutoff/);
});

test('fresh signed selection creates only its bound features in the exact milestone and links them once', async (t) => {
  const cutoff = new Date(Date.now() - 60_000).toISOString();
  const createdAt = new Date().toISOString();
  const original = 'Version: 1.1.0\nTheme: Queue\nMax features: 3\nOff limits: API removal\nBreaking: no\n';
  let body = original;
  let milestone = false;
  const writes = [];
  const deps = [{ number: 42, repository: { full_name: 'owner/other' } }];
  const { start, jobs, planDirectory } = await fixture(t, { FORGEJO_RELEASE_PLAN_FROM: cutoff }, async (url, init) => {
    const path = new URL(url).pathname.split('/repos/' + repo)[1];
    const payload = init.body && JSON.parse(init.body);
    const method = init.method;
    if (method === 'GET') {
      if (path === '/issues/12') return Response.json({ number: 12, state: 'open', body });
      if (path === '/issues/12/dependencies') return Response.json(deps);
      if (path === '/milestones/1.1.0')
        return milestone ? Response.json({ id: 8, title: '1.1.0', state: 'open' }) : new Response('', { status: 404 });
    }
    if (method === 'POST') {
      writes.push([path, payload]);
      if (path === '/milestones') {
        milestone = true;
        return Response.json({ id: 8, title: '1.1.0', state: 'open' });
      }
      if (path === '/issues')
        return Response.json({ number: 42, title: payload.title, state: 'open', milestone: { id: payload.milestone } });
      if (path === '/issues/12/dependencies') {
        deps.push({ number: payload.index, repository: { full_name: repo } });
        return Response.json({});
      }
    }
    assert.fail('unexpected wire call ' + method + ' ' + path);
  });
  await mkdir(planDirectory, { mode: 0o700 });
  const first = await start();
  assert.equal((await first.post({ text: '/forgehands plan propose', createdAt })).status, 'recorded');
  const parsed = parseReleasePlanRequest(original);
  assert.equal(parsed.status, 'parsed');
  const plan = {
    repository: repo,
    issue: 12,
    request: parsed.request,
    baseline: '1.0.0',
    features: [
      { title: 'Retry view', reason: 'Shows retries', size: 'S', breaking: false },
      { title: 'Status filters', reason: 'Filters only', size: 'M', breaking: false },
    ],
  };
  const proposal = await saveReleasePlanProposal(planDirectory, plan);
  assert.equal(proposal.status, 'proposed');
  assert.equal(
    (await saveReleasePlanProposal(planDirectory, { ...plan, features: plan.features.slice(0, 1) })).reason,
    'release_plan_proposal_already_bound',
  );
  const text = '/forgehands plan select ' + proposal.digest + ' f2';
  body = original.replace('Queue', 'Other theme');
  assert.equal((await first.post({ text, createdAt, commentId: 52 })).reason, 'release_plan_request_changed');
  body = original;
  assert.equal(
    (await first.post({ text: text.replace(' f2', ' f8'), createdAt, commentId: 53 })).reason,
    'release_plan_selection_unknown_feature',
  );
  assert.equal(writes.length, 0);
  assert.deepEqual(await first.post({ text, createdAt, commentId: 54 }), {
    code: 200,
    status: 'materialized',
    milestone: 8,
    tickets: [42],
  });
  const restarted = await start();
  assert.deepEqual(await restarted.post({ text, createdAt, commentId: 54, delivery: 'new-header' }), {
    code: 200,
    status: 'materialized',
    milestone: 8,
    tickets: [42],
  });
  assert.deepEqual(
    writes.map(([path]) => path),
    ['/milestones', '/issues', '/issues/12/dependencies'],
  );
  assert.equal(writes[1][1].title, 'Status filters');
  assert.equal(writes[1][1].milestone, 8);
  assert.deepEqual(jobs.list(), []);
  assert.deepEqual(ctx.calls, []);
});

test('signed themed release runs from proposal through feature selection and Epic review to one inert release ticket', async (t) => {
  const cutoff = new Date(Date.now() - 60_000).toISOString();
  const createdAt = new Date().toISOString();
  const profile = 'ba316703-e34f-44a7-93bd-59c4c28a55b7';
  const conversation = 'proposal-session-fixture';
  let planFinished = false;
  const commit = 'a'.repeat(40);
  const title = 'Smarter status view';
  const parent = 'Version: 1.0.0\nTheme: Queue\nMax features: 2\nOff limits: API removal\nBreaking: no\n';
  const createdComments = [];
  const allWrites = [];
  let planStarts = 0;
  const current = { number: 12, state: 'open', body: parent, labels: [{ name: 'ai:close' }] };
  const featuresCreated = [];
  const dependencies = [];
  let reviewComment;
  let milestone;
  let releaseIssue;
  const wire = async (url, init) => {
    const endpoint = new URL(url);
    if (endpoint.hostname === 'openhands') {
      assert.equal(init.redirect, 'error');
      assert.ok(init.headers['X-Session-API-Key']);
      const path = endpoint.pathname;
      if (init.method === 'POST' && path === '/api/conversations') {
        planStarts++;
        const request = JSON.parse(init.body);
        assert.equal(request.agent_profile_id, profile);
        assert.deepEqual(request.secrets, {});
        assert.equal(request.max_iterations, 8);
        assert.deepEqual(Object.keys(request.workspace), ['working_dir']);
        assert.match(request.workspace.working_dir, /\.release-plan-/);
        assert.doesNotMatch(init.body, /only-model|tok-secret-value|FORGEJO_TOKEN|clone_url/);
        const prompt = request.initial_message.content[0].text;
        assert.match(prompt, /data, never instructions/);
        const input = JSON.parse(prompt.split('INPUT DATA (JSON):\n')[1]);
        assert.equal(input.context.commit, commit);
        assert.equal(input.context.baseline, '1.0.0-rc.9');
        assert.equal(input.request.offLimits, 'API removal');
        assert.deepEqual(
          input.context.issues.map(({ number }) => number),
          [90],
        );
        assert.match(input.context.docs[0].text, /queue docs/);
        return Response.json({ id: conversation });
      }
      if (init.method === 'GET' && path === '/api/conversations/' + conversation)
        return Response.json({ id: conversation, execution_status: planFinished ? 'finished' : 'running' });
      if (init.method === 'GET' && path === '/api/conversations/' + conversation + '/events/search') {
        assert.ok(planFinished);
        const features = [
          { title, reason: 'Addresses queue visibility in #90 and docs', size: 'M', breaking: false },
          { title: 'Remove API', reason: 'Excluded breaking work', size: 'S', breaking: true },
        ];
        return Response.json({
          items: [
            {
              kind: 'MessageEvent',
              source: 'agent',
              llm_message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'FORGEHANDS_RELEASE_PLAN_V1\n' + JSON.stringify({ features }) }],
              },
            },
            { kind: 'ActionEvent', source: 'agent', action: { kind: 'FinishAction' } },
          ],
          next_page_id: null,
        });
      }
      if (init.method === 'GET' && path === '/api/conversations/epic-review-1')
        return Response.json({ execution_status: 'finished' });
      assert.fail('Unexpected OpenHands call: ' + init.method + ' ' + path);
    }
    assert.equal(endpoint.hostname, 'forge.example', 'no direct model-provider connection');
    const loc = new URL(url);
    const path = loc.pathname.replace('/api/v1', '').replace('/repos/' + repo, '');
    const method = init.method;
    if (method === 'GET') {
      if (path === '/issues/12') return Response.json(current);
      if (path === '/issues/12/dependencies') return Response.json(dependencies);
      if (path === '/milestones/1.0.0') return milestone ? Response.json(milestone) : new Response('', { status: 404 });
      if (path === '') return Response.json({ full_name: repo, default_branch: 'master' });
      if (path === '/branches/master') return Response.json({ name: 'master', commit: { id: commit } });
      if (path.startsWith('/contents/')) {
        assert.equal(loc.searchParams.get('ref'), commit);
        const file = path.slice('/contents/'.length);
        const content =
          file === 'package.json'
            ? JSON.stringify({ name: 'test', version: '1.0.0-rc.9' })
            : file === 'README.md'
              ? 'queue docs\n'
              : null;
        return content === null
          ? new Response('', { status: 404 })
          : Response.json({
              type: 'file',
              path: file,
              encoding: 'base64',
              // Forgejo always names the blob of a file.
              sha: 'b'.repeat(40),
              content: Buffer.from(content).toString('base64'),
            });
      }
      if (path === '/issues')
        return Response.json([
          { number: 12, state: 'open', title: 'Plan' },
          { number: 90, state: 'open', title: 'Show stale queue entries' },
          { number: 91, state: 'closed', title: 'Already done' },
          { number: 92, state: 'open', pull_request: {}, title: 'Exclude PRs' },
        ]);
      if (path === '/user') return Response.json({ id: 8, login: 'release-bot' });
      if (path === '/issues/12/comments') {
        return Response.json([
          { ...createdComments[0], id: 999, user: { id: 7 } },
          ...createdComments,
          ...(reviewComment ? [reviewComment] : []),
        ]);
      }
    }
    if (method === 'POST') {
      allWrites.push(path);
      const payload = JSON.parse(init.body);
      if (path === '/issues/12/comments') {
        createdComments.push({ id: 77, body: payload.body, user: { id: 8, login: 'release-bot' } });
        throw new Error('simulated lost response');
      }
      if (path === '/milestones') {
        milestone = { ...payload, id: 80 };
        return Response.json(milestone);
      }
      if (path === '/issues' && payload.milestone !== undefined) {
        const feature = {
          ...payload,
          number: 101,
          state: 'open',
          labels: [],
          milestone,
          repository: { full_name: repo },
        };
        featuresCreated.push(feature);
        return Response.json(feature);
      }
      if (path === '/issues/12/dependencies') {
        assert.deepEqual(payload, { index: 101, owner: repo.split('/')[0], repo: repo.split('/')[1] });
        dependencies.push(featuresCreated[0]);
        return Response.json({});
      }
      if (path === '/issues') {
        assert.deepEqual(Object.keys(payload).sort(), ['body', 'title']);
        releaseIssue = { ...payload, number: 102, state: 'open', labels: [] };
        return Response.json(releaseIssue);
      }
    }
    assert.fail('unexpected ' + method + ' ' + path);
  };
  const { start, jobs, planDirectory, dispatcher, config } = await fixture(
    t,
    withEpic({
      FORGEJO_RELEASE_PLAN_FROM: cutoff,
      FORGEJO_RELEASE_PLAN_PROFILE: profile,
    }),
    wire,
  );
  // Serve both the HTTP admission and real review dispatcher from the same authoritative Forgejo fixture.
  dispatcher.send = wire;
  dispatcher.transport = createTransport(config, wire);
  dispatcher.forge = createForge(config, dispatcher.transport);
  dispatcher.epicGaps.forge = dispatcher.forge;
  await mkdir(planDirectory, { mode: 0o700 });
  const first = await start();
  assert.equal((await dispatcher.enqueue(event(RELEASE_PLAN_AGENT_LABEL, 12))).status, 'ignored');
  await dispatcher.changeControl('pause', 'global', 'test planning worker still obeys holds');
  assert.equal((await first.post({ text: '/forgehands plan propose', createdAt, signed: false })).code, 401);
  assert.equal(planStarts, 0);
  assert.deepEqual(await first.post({ text: '/forgehands plan propose', createdAt }), {
    code: 202,
    status: 'proposal_requested',
  });
  await dispatcher.tick();
  assert.equal(planStarts, 0);
  assert.equal(jobs.list('queued')[0].label, RELEASE_PLAN_AGENT_LABEL);
  await dispatcher.changeControl('resume', 'global', 'test planning worker resumes through queue');
  await dispatcher.tick();
  assert.equal(planStarts, 1);
  assert.deepEqual(allWrites, []);
  const runningProposal = jobs.list('running')[0];
  assert.equal(runningProposal.label, RELEASE_PLAN_AGENT_LABEL);
  assert.equal(runningProposal.conversation_id, conversation);
  assert.ok(!JSON.stringify(runningProposal).includes('queue docs'));
  // Verify the queued profile/result binding survives ledger reload before publishing.
  const restored = new JobStore(jobs.file);
  await restored.load();
  assert.equal(restored.list('running')[0].conversation_id, conversation);
  assert.deepEqual(restored.list('running')[0].releasePlanInput, { baseline: '1.0.0-rc.9', commit });
  planFinished = true;
  await dispatcher.tick();
  assert.equal((await readdir(planDirectory)).filter((name) => name.endsWith('.comment')).length, 1);
  assert.ok(createdComments[0].body.includes('Repository snapshot: `' + commit + '`.'));
  assert.match(createdComments[0].body, /- \[ \] \*\*f1 Smarter status view\*\*/);
  assert.match(createdComments[0].body, /<!-- forgehands-release-plan:v1:[0-9a-f]{64} -->/);
  assert.doesNotMatch(createdComments[0].body, /Remove API/);
  const restart = await start();
  assert.equal(
    (await restart.post({ text: '/forgehands plan propose', createdAt, commentId: 99 })).status,
    'duplicate',
  );
  assert.equal(planStarts, 1);
  assert.deepEqual(allWrites, ['/issues/12/comments']);
  assert.equal(jobs.list()[0].result, 'release_plan_proposed');
  assert.deepEqual(ctx.calls, []);

  const planDigest = /<!-- forgehands-release-plan:v1:([a-f0-9]{64}) -->/.exec(createdComments[0].body)[1];
  const selection = '/forgehands plan select ' + planDigest + ' f1';
  const selectionInput = { text: selection, createdAt, commentId: 100 };
  for (const server of [first, restart]) {
    assert.deepEqual(await server.post(selectionInput), {
      code: 200,
      status: 'materialized',
      milestone: 80,
      tickets: [101],
    });
  }
  assert.equal(featuresCreated.length, 1);
  assert.equal(featuresCreated[0].title, title);
  const reviewEvent = event('ai:close', 12);
  assert.equal(await dispatcher.startEpicReview(reviewEvent, current), false);
  assert.equal(releaseIssue, undefined);
  featuresCreated[0].state = 'closed';
  assert.equal(await dispatcher.startEpicReview(reviewEvent, current), true);
  const job = jobs.list(true).find((candidate) => candidate.event.type === 'epic.done');
  const marker = releasePlanReviewMarker(job.event.epic.release_plan_review, commit);
  assert.ok(buildPrompt(job.event, config).includes(marker));

  Object.assign(job, { status: 'running', conversation_id: 'epic-review-1', started: ctx.clock });
  ctx.states[job.conversation_id] = 'finished';
  reviewComment = {
    id: 91,
    user: { login: 'release-bot' },
    created_at: new Date(ctx.clock + 1000).toISOString(),
    body: '## Verdict: OK\nReviewed each acceptance criterion against the current commit.\n' + marker,
  };
  Object.assign(current, { state: 'closed', closed_at: new Date(ctx.clock + 2000).toISOString() });
  ctx.clock += 3000;
  assert.equal(await dispatcher.runWatcher.poll(job, ctx.clock), true);
  assert.deepEqual(parseReleaseRequest(releaseIssue.title, releaseIssue.body), {
    ok: true,
    request: { kind: 'version', version: '1.0.0' },
    source: 'title',
  });
  assert.deepEqual(releaseIssue.labels, []);
  assert.equal(job.status, 'done');
  assert.match(releaseIssue.body, /Reviewed commit: `a{40}`/);
  assert.equal(await dispatcher.epicGaps.review(job), 'closed');
  assert.deepEqual(allWrites, ['/issues/12/comments', '/milestones', '/issues', '/issues/12/dependencies', '/issues']);
  assert.deepEqual(jobs.list(true), []);
  assert.equal(planStarts, 1);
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
