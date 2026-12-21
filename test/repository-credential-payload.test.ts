// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// An enrolled repository's conversation gets only its dedicated role credential, the bound forge URL and the per-start Git config file.

import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { credentialRoleOf, enrolledStartSecrets, managedReviewerSecrets } from '#src/agent/epic-reviewer-start.js';
import { loadConfig } from '#src/config.js';
import { parseRepositoryCredentials } from '#src/runtime/config/repository-credentials.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import { CHANGES, ctx, env, event, FREE, fakeApi, prEvent, starts, WORKER } from './helpers/direct.ts';

const WORKER_CANARY = 'canary-worker-token-7f3a9c';
const OTHER_CANARY = 'canary-other-token-2b8d1e';
const REVIEWER_CANARY = 'canary-reviewer-token-5e1d0a';
const OTHER_REPO = 'owner/other';
const secretEnv = {
  FORGEHANDS_WORKER_TOKEN: WORKER_CANARY,
  FORGEHANDS_OTHER_TOKEN: OTHER_CANARY,
  FORGEHANDS_REVIEWER_TOKEN: REVIEWER_CANARY,
};
const GIT_CONFIG = /\/\.gitconfig\.d\/[0-9a-f-]{36}\.gitconfig/;

// The trusted policy as the composition root decodes it from the mounted file.
const policy = (map, env = secretEnv) => parseRepositoryCredentials(map, env, new Map());

// A dispatcher over the shared fixtures; `logs` collects what the start path logs, `send` replaces the OpenHands fake.
// `routed` is the instance routing of epic #1412: the payload tests opt into the routed path, the held tests keep the production default.
async function build({ extra = {}, labelRoutes, credentials, send, routed = true } = {}) {
  const logs = [];
  const logger = { error: (...parts) => logs.push(parts.join(' ')) };
  const config = loadConfig(
    env({
      ALLOWED_REPOS: 'owner/hello,owner/other',
      ...(labelRoutes ? { LABEL_ROUTES: JSON.stringify(labelRoutes) } : {}),
      ...extra,
    }),
  );
  if (credentials) config.repositoryCredentials = credentials;
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const dispatcher = createDispatcher(
    config,
    jobs,
    send ?? fakeApi(),
    logger,
    () => ctx.clock,
    undefined,
    undefined,
    new Map(),
    routed,
  );
  return { config, jobs, dispatcher, logs };
}

const issue = (number, repo = 'owner/hello') =>
  event(
    'ai:ready',
    number,
    repo === 'owner/hello'
      ? {}
      : {
          repository: { full_name: repo, clone_url: 'https://forge.example/' + repo + '.git', default_branch: 'main' },
        },
  );

// The payload of a start without the per-start Git config path, which is random by design.
const normalized = (body) => JSON.parse(JSON.stringify(body).replace(GIT_CONFIG, '/.gitconfig.d/PER-START.gitconfig'));

test('an enrolled worker start sends only its dedicated token, the bound forge URL and the Git config file', async () => {
  const { dispatcher } = await build({ credentials: policy({ 'owner/hello': { worker: 'FORGEHANDS_WORKER_TOKEN' } }) });
  await dispatcher.enqueue(issue(1));
  await dispatcher.tick();
  const [start] = starts();
  assert.deepEqual(Object.keys(start.body.secrets), ['FORGEJO_TOKEN', 'FORGEJO_URL', 'GIT_CONFIG_GLOBAL']);
  assert.equal(start.body.secrets.FORGEJO_TOKEN.value, WORKER_CANARY);
  assert.equal(start.body.secrets.FORGEJO_URL.value, 'https://forge.example');
  assert.match(start.body.secrets.GIT_CONFIG_GLOBAL.value, GIT_CONFIG);
  const wire = JSON.stringify(start.body);
  assert.ok(!wire.includes('tok-secret-value'), 'the legacy forge token is not sent to an enrolled repository');
  assert.ok(!wire.includes(REVIEWER_CANARY));
});

test('two enrolled repositories each get only their own role credential', async () => {
  const { dispatcher } = await build({
    credentials: policy({
      'owner/hello': { worker: 'FORGEHANDS_WORKER_TOKEN' },
      'owner/other': { worker: 'FORGEHANDS_OTHER_TOKEN' },
    }),
  });
  await dispatcher.enqueue(issue(1));
  await dispatcher.enqueue(issue(2, OTHER_REPO));
  await dispatcher.tick();
  const [hello, other] = starts();
  assert.equal(hello.body.secrets.FORGEJO_TOKEN.value, WORKER_CANARY);
  assert.equal(other.body.secrets.FORGEJO_TOKEN.value, OTHER_CANARY);
  assert.ok(!JSON.stringify(hello.body).includes(OTHER_CANARY));
  assert.ok(!JSON.stringify(other.body).includes(WORKER_CANARY));
});

test('an enrolled start with no worker role is held before any OpenHands request', async () => {
  const { dispatcher, jobs, logs } = await build({
    credentials: policy({ 'owner/hello': { reviewer: 'FORGEHANDS_REVIEWER_TOKEN' } }),
  });
  await dispatcher.enqueue(issue(3));
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.ok(jobs.list(true).some((job) => job.status === 'queued'));
  assert.ok(logs.some((line) => line.includes('start held, repository credentials: the role has no credential')));
  assert.ok(!logs.join('\n').includes(REVIEWER_CANARY));
});

test('a broker-required worker role holds the enrolled start as unsupported, without a request', async () => {
  const { dispatcher, logs } = await build({ credentials: policy({ 'owner/hello': { worker: 'broker-required' } }) });
  await dispatcher.enqueue(issue(4));
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.ok(logs.some((line) => line.includes('the credential broker is not supported yet')));
});

test('a fallback that changes the credential role holds the enrolled start without a request', async () => {
  const { dispatcher, logs } = await build({
    labelRoutes: {
      'ai:ready': { profile: WORKER, tier: 'cheap', fallback_to: 'ai:review' },
      'ai:review': { profile: FREE, tier: 'free', on: 'ci_success' },
    },
    credentials: policy({
      'owner/hello': { worker: 'FORGEHANDS_WORKER_TOKEN', reviewer: 'FORGEHANDS_REVIEWER_TOKEN' },
    }),
  });
  dispatcher.scheduler.cooldowns.set('cheap', ctx.clock + 60000);
  await dispatcher.enqueue(issue(5));
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.ok(logs.some((line) => line.includes('the fallback route has another credential role')));
});

test('a same-role fallback keeps the enrolled worker credential', async () => {
  const { dispatcher } = await build({
    extra: { MAX_CONCURRENT_PER_TIER: '2' },
    labelRoutes: {
      'ai:ready': { profile: WORKER, tier: 'cheap', fallback_to: 'ai:ready-free' },
      'ai:ready-free': { profile: FREE, tier: 'free' },
    },
    credentials: policy({ 'owner/hello': { worker: 'FORGEHANDS_WORKER_TOKEN' } }),
  });
  dispatcher.scheduler.cooldowns.set('cheap', ctx.clock + 60000);
  await dispatcher.enqueue(issue(6));
  await dispatcher.tick();
  const [start] = starts();
  assert.equal(start.body.agent_profile_id, FREE);
  assert.equal(start.body.secrets.FORGEJO_TOKEN.value, WORKER_CANARY);
});

test('a restart reads the trusted policy again: a changed binding is used and a removed role holds', async () => {
  const first = await build({ credentials: policy({ 'owner/hello': { worker: 'FORGEHANDS_WORKER_TOKEN' } }) });
  await first.dispatcher.enqueue(issue(7));
  await first.dispatcher.tick();
  assert.equal(starts()[0].body.secrets.FORGEJO_TOKEN.value, WORKER_CANARY);

  ctx.calls = [];
  const restarted = await build({ credentials: policy({ 'owner/hello': { worker: 'FORGEHANDS_OTHER_TOKEN' } }) });
  await restarted.dispatcher.enqueue(issue(8));
  await restarted.dispatcher.tick();
  assert.equal(starts()[0].body.secrets.FORGEJO_TOKEN.value, OTHER_CANARY);

  ctx.calls = [];
  const withoutRole = await build({
    credentials: policy({ 'owner/hello': { reviewer: 'FORGEHANDS_REVIEWER_TOKEN' } }),
  });
  await withoutRole.dispatcher.enqueue(issue(9));
  await withoutRole.dispatcher.tick();
  assert.equal(starts().length, 0);
});

test('an unenrolled repository keeps the legacy payload byte for byte', async () => {
  const legacy = await build();
  await legacy.dispatcher.enqueue(issue(10));
  await legacy.dispatcher.tick();
  const before = normalized(starts()[0].body);
  await legacy.jobs.persist(ctx.clock);
  await rm(join(ctx.dir, 'jobs.json'), { force: true });
  ctx.calls = [];

  // Another repository is enrolled: owner/hello must not change.
  const enrolledElsewhere = await build({
    credentials: policy({ 'owner/other': { worker: 'FORGEHANDS_OTHER_TOKEN' } }),
  });
  await enrolledElsewhere.dispatcher.enqueue(issue(10));
  await enrolledElsewhere.dispatcher.tick();
  assert.equal(JSON.stringify(normalized(starts()[0].body)), JSON.stringify(before));
});

test('a downstream error that echoes a credential never reaches the job, the log or the ledger', async () => {
  const echoing = async (url, request) => {
    if (request.method === 'POST' && new URL(url).pathname === '/api/conversations') {
      return {
        ok: false,
        status: 400,
        json: async () => ({ detail: WORKER_CANARY }),
        text: async () => WORKER_CANARY,
      };
    }
    return fakeApi()(url, request);
  };
  const { dispatcher, jobs, logs } = await build({
    credentials: policy({ 'owner/hello': { worker: 'FORGEHANDS_WORKER_TOKEN' } }),
    send: echoing,
  });
  await dispatcher.enqueue(issue(12));
  await dispatcher.tick();
  const [job] = jobs.list(true);
  assert.equal(job.error, 'HTTP 400');
  assert.ok(!JSON.stringify(job).includes(WORKER_CANARY));
  assert.ok(!logs.join('\n').includes(WORKER_CANARY));
  await jobs.persist(ctx.clock);
  const ledger = await readFile(join(ctx.dir, 'jobs.json'), 'utf8');
  assert.ok(!ledger.includes(WORKER_CANARY));
  assert.ok(!ledger.includes(OTHER_CANARY));
});

test('the role of a run is taken from the trusted route kind, not from the repository', () => {
  assert.equal(credentialRoleOf({ kind: 'issue', planner: false, managed: false }), 'worker');
  assert.equal(credentialRoleOf({ kind: 'ci_success', planner: false, managed: false }), 'reviewer');
  assert.equal(credentialRoleOf({ kind: 'epic_done', planner: false, managed: true }), 'managedReviewer');
  // A planner run and a kind without a role have none, so an enrolled repository holds them.
  assert.equal(credentialRoleOf({ kind: 'issue', planner: true, managed: false }), undefined);
  assert.equal(credentialRoleOf({ kind: 'release', planner: false, managed: false }), undefined);
});

test('a ci_failure and a conflict round of a pull request get the worker role, like a fix round', () => {
  assert.equal(credentialRoleOf({ kind: 'ci_failure', planner: false, managed: false }), 'worker');
  assert.equal(credentialRoleOf({ kind: 'conflict', planner: false, managed: false }), 'worker');
  // A planner label on either round is not a worker run, so it stays held.
  assert.equal(credentialRoleOf({ kind: 'ci_failure', planner: true, managed: false }), undefined);
  assert.equal(credentialRoleOf({ kind: 'conflict', planner: true, managed: false }), undefined);
});

test('an enrolled start is held until instance routing exists, before any OpenHands request', async () => {
  const { dispatcher, jobs, logs } = await build({
    routed: false,
    credentials: policy({ 'owner/hello': { worker: 'FORGEHANDS_WORKER_TOKEN' } }),
  });
  await dispatcher.enqueue(issue(20));
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.ok(jobs.list(true).some((job) => job.status === 'queued'));
  assert.ok(
    logs.some((line) =>
      line.includes(
        'start held, repository credentials: instance routing for enrolled repositories is not available yet',
      ),
    ),
  );
  assert.ok(!logs.join('\n').includes(WORKER_CANARY));
});

test('an unenrolled repository keeps its payload while instance routing is off', async () => {
  const { dispatcher } = await build({
    routed: false,
    credentials: policy({ 'owner/other': { worker: 'FORGEHANDS_OTHER_TOKEN' } }),
  });
  await dispatcher.enqueue(issue(21));
  await dispatcher.tick();
  const [start] = starts();
  assert.ok(start, 'the unenrolled start is sent');
  assert.equal(JSON.stringify(start.body).includes(OTHER_CANARY), false);
  assert.equal(JSON.stringify(start.body).includes(WORKER_CANARY), false);
});

test('a fix round of a pull request starts with the worker credential, not held', async () => {
  assert.equal(credentialRoleOf({ kind: 'pull_request', planner: false, managed: false }), 'worker');
  // A planner label on a pull request is not a worker run, so it stays held.
  assert.equal(credentialRoleOf({ kind: 'pull_request', planner: true, managed: false }), undefined);
  const { dispatcher } = await build({
    labelRoutes: { 'ai:changes': { profile: CHANGES, tier: 'free', max_iterations: 90, on: 'pull_request' } },
    credentials: policy({ 'owner/hello': { worker: 'FORGEHANDS_WORKER_TOKEN' } }),
  });
  await dispatcher.enqueue(prEvent());
  await dispatcher.tick();
  const [start] = starts();
  assert.ok(start, 'the fix round is started');
  assert.deepEqual(Object.keys(start.body.secrets), ['FORGEJO_TOKEN', 'FORGEJO_URL', 'GIT_CONFIG_GLOBAL']);
  assert.equal(start.body.secrets.FORGEJO_TOKEN.value, WORKER_CANARY);
});

test('an enrolled managed Epic review is held until its identity match exists', () => {
  const entry = { managedReviewer: { mode: 'static', value: REVIEWER_CANARY } };
  const held = enrolledStartSecrets({
    entry,
    role: 'managedReviewer',
    effectiveRole: 'managedReviewer',
    forgeUrl: 'https://forge.example',
    tokenName: 'FORGEJO_TOKEN',
    gitConfigGlobal: '/x/.gitconfig',
  });
  assert.equal(held.ok, false);
  assert.ok(!JSON.stringify(held).includes(REVIEWER_CANARY));
});

test('a managed Epic review keeps its own allowlist and no enrolled secret', () => {
  const config = {
    epicReviewers: new Map([['owner/hello', { keySecret: 'EPIC_KEY' }]]),
    forgeAccess: { url: 'https://forge.example' },
  };
  process.env.EPIC_KEY = 'ssh-key-value';
  try {
    const secrets = managedReviewerSecrets(config, 'owner/hello', '/x/.gitconfig');
    assert.deepEqual(Object.keys(secrets).sort(), ['EPIC_REVIEWER_SSH_KEY', 'FORGEJO_URL', 'GIT_CONFIG_GLOBAL']);
  } finally {
    delete process.env.EPIC_KEY;
  }
});

test('an enrolled start without a bound forge URL is held', () => {
  const held = enrolledStartSecrets({
    entry: { worker: { mode: 'static', value: WORKER_CANARY } },
    role: 'worker',
    effectiveRole: 'worker',
    forgeUrl: undefined,
    tokenName: 'FORGEJO_TOKEN',
    gitConfigGlobal: '/x/.gitconfig',
  });
  assert.deepEqual(held, { ok: false, reason: 'no forge URL is bound to this start' });
});

const READER_CANARY = 'canary-reader-token-9c4e2f';
const PUBLISHER_CANARY = 'canary-publisher-token-1a6d7b';
const readerEnv = {
  ...secretEnv,
  FORGEHANDS_READER_TOKEN: READER_CANARY,
  FORGEHANDS_PUBLISHER_TOKEN: PUBLISHER_CANARY,
};

test('a reader role decodes as its own identity and refuses a value a write role already uses', () => {
  const decoded = policy(
    { 'owner/hello': { worker: 'FORGEHANDS_WORKER_TOKEN', reader: 'FORGEHANDS_READER_TOKEN' } },
    readerEnv,
  );
  assert.deepEqual(decoded.get('owner/hello').reader, { mode: 'static', value: READER_CANARY });
  assert.throws(
    () => policy({ 'owner/hello': { worker: 'FORGEHANDS_WORKER_TOKEN', reader: 'FORGEHANDS_WORKER_TOKEN' } }),
    /already bound to another role/,
  );
  assert.deepEqual(policy({ 'owner/hello': { reader: 'broker-required' } }).get('owner/hello').reader, {
    mode: 'broker-required',
  });
});

test('a reader binding that names a publisher or control secret is refused before dispatch', () => {
  const reserved = new Map([['FORGEHANDS_PUBLISHER_TOKEN', [PUBLISHER_CANARY]]]);
  assert.throws(
    () => parseRepositoryCredentials({ 'owner/hello': { reader: 'FORGEHANDS_PUBLISHER_TOKEN' } }, readerEnv, reserved),
    /binding name is reserved/,
  );
  // A reader value that equals a reserved value is refused even under another binding name.
  const aliased = { ...readerEnv, FORGEHANDS_ALIAS_TOKEN: PUBLISHER_CANARY };
  assert.throws(
    () => parseRepositoryCredentials({ 'owner/hello': { reader: 'FORGEHANDS_ALIAS_TOKEN' } }, aliased, reserved),
    /credential value is reserved/,
  );
});

test('an enrolled worker start with a reader identity sends no reader, publisher or control secret', async () => {
  const { dispatcher } = await build({
    credentials: policy(
      { 'owner/hello': { worker: 'FORGEHANDS_WORKER_TOKEN', reader: 'FORGEHANDS_READER_TOKEN' } },
      readerEnv,
    ),
  });
  await dispatcher.enqueue(issue(1));
  await dispatcher.tick();
  const [start] = starts();
  assert.deepEqual(Object.keys(start.body.secrets), ['FORGEJO_TOKEN', 'FORGEJO_URL', 'GIT_CONFIG_GLOBAL']);
  assert.equal(start.body.secrets.FORGEJO_TOKEN.value, WORKER_CANARY);
  const wire = JSON.stringify(start.body);
  assert.ok(!wire.includes(READER_CANARY), 'the reader identity does not reach a worker start');
  assert.ok(!wire.includes(PUBLISHER_CANARY), 'the publisher secret does not reach a worker start');
});
