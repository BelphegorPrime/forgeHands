// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// An enrolled repository's conversation gets only its dedicated role credential, the bound forge URL and the per-start Git config file.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stringify } from 'yaml';
import { credentialRoleOf, enrolledStartSecrets, managedReviewerSecrets } from '#src/agent/epic-reviewer-start.js';
import { loadConfig } from '#src/config.js';
import { parseRepositoryCredentials } from '#src/runtime/config/repository-credentials.js';
import { createDispatcher, registerDispatcher } from '#src/runtime/dispatcher.js';
import { createForgeHandsServices } from '#src/runtime/services.js';
import { JobStore } from '#src/store/jobs.js';
import {
  CHANGES,
  ciEvent,
  ctx,
  env,
  event,
  FREE,
  fakeApi,
  prEvent,
  REVIEWER,
  starts,
  WORKER,
} from './helpers/direct.ts';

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

// Per-repository bindings over the configured instances, as the composition root snapshots them.
const routingSnapshot = (bindings) => ({
  bindings: new Map(Object.entries(bindings)),
  instances: new Map([
    ['default', { url: 'https://forge.example', kind: 'forgejo' }],
    ['beta', { url: 'https://beta.example', kind: 'forgejo' }],
  ]),
});
const DEFAULT_ROUTING = routingSnapshot({ 'owner/hello': 'default', 'owner/other': 'default' });

// A dispatcher over the shared fixtures; `logs` collects what the start path logs, `send` replaces the OpenHands fake.
async function build({ extra = {}, labelRoutes, credentials, send, routing = DEFAULT_ROUTING } = {}) {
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
  config.repositoryInstanceRouting = routing;
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const dispatcher = createDispatcher(config, jobs, send ?? fakeApi(), logger, () => ctx.clock);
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

test('an enrolled start is held with a missing repository instance binding before any OpenHands request', async () => {
  const { dispatcher, jobs, logs } = await build({
    routing: routingSnapshot({ 'owner/other': 'default' }),
    credentials: policy({ 'owner/hello': { worker: 'FORGEHANDS_WORKER_TOKEN' } }),
  });
  await dispatcher.enqueue(issue(20));
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.ok(jobs.list(true).some((job) => job.status === 'queued'));
  assert.ok(
    logs.some((line) =>
      line.includes('start held, repository credentials: repository instance binding is missing'),
    ),
  );
  assert.ok(!logs.join('\n').includes(WORKER_CANARY));
});

test('an unenrolled repository keeps its payload while repository instance bindings are missing', async () => {
  const { dispatcher } = await build({
    routing: routingSnapshot({}),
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


const FORGE_TOKEN_CANARY = 'canary-active-forge-token-1d4b';
const UNUSED_AGENT_CANARY = 'canary-unused-agent-secret-7a2c';
const CONTROL_CANARY = 'canary-control-token-3e8f';
const OPENHANDS_KEY_CANARY = 'canary-openhands-api-key-5c9d';
const WEBHOOK_CANARY = 'canary-webhook-secret-2b6e8a10';
const DEFAULT_FORGE_TOKEN_CANARY = 'canary-default-forge-token-9f1a';
const DEFAULT_FORGE_WEBHOOK_CANARY = 'canary-default-webhook-secret-4d7c';
const BETA_FORGE_TOKEN_CANARY = 'canary-beta-forge-token-6e2b';
const BETA_FORGE_WEBHOOK_CANARY = 'canary-beta-webhook-secret-8a5f';

async function startServer(handler) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url, 'http://127.0.0.1');
    const reply = await handler(req, body, url);
    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
}

function forgeHandler(req, _body, url) {
  const path = url.pathname;
  if (req.method === 'GET') {
    if (path === '/api/v1/user') return { body: { login: 'worker-login' } };
    if (path === '/api/v1/repos/owner/hello/pulls/34')
      return {
        body: {
          number: 34,
          state: 'open',
          merged: false,
          title: 'WIP: Fix it',
          body: 'Closes #26',
          base: { ref: 'main' },
          head: { ref: 'ai/issue-26', sha: 'abcdef0123456789' },
          labels: [],
        },
      };
    if (path === '/api/v1/repos/owner/hello/pulls') return { body: [] };
    if (/^\/api\/v1\/repos\/owner\/hello\/issues\/\d+$/.test(path)) {
      const number = Number(path.split('/').pop());
      return { body: { number, state: 'open', title: 'T', body: 'B', labels: [] } };
    }
    if (/^\/api\/v1\/repos\/owner\/hello\/issues\/\d+\/dependencies$/.test(path)) return { body: [] };
    if (/^\/api\/v1\/repos\/owner\/hello\/issues\/\d+\/comments$/.test(path)) return { body: [] };
    if (/^\/api\/v1\/repos\/owner\/hello\/issues\/\d+\/labels$/.test(path)) return { body: [] };
    if (/^\/api\/v1\/repos\/owner\/hello\/pulls\/\d+\/files$/.test(path)) return { body: [] };
    if (/^\/api\/v1\/repos\/owner\/hello\/commits\/[0-9a-f]+\/status$/.test(path))
      return { body: { state: 'success', total_count: 1, statuses: [] } };
  }
  if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE') return { body: {} };
  return { status: 404, body: { message: 'not found' } };
}

async function mountedFixture(t, { defaultUrl, defaultKind, repositoryInstances = { 'owner/hello': 'default' } } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-mounted-'));
  const state = { services: undefined, servers: [], openHandsRequests: [] };
  t.after(async () => {
    await state.services?.scope.dispose();
    await state.services?.closeLog();
    await Promise.all(state.servers.map((server) => server.close()));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  const openHands = await startServer((req, body, url) => {
    state.openHandsRequests.push({ method: req.method, path: url.pathname, body, headers: req.headers });
    if (req.method === 'POST' && url.pathname === '/api/conversations') {
      state.conversations = (state.conversations ?? 0) + 1;
      return { status: 201, body: { id: 'conv-mounted-' + state.conversations } };
    }
    return {
      status: 200,
      body: {
        execution_status: 'running',
        metrics: null,
        stats: { usage_to_metrics: { default: { accumulated_cost: 0 } } },
      },
    };
  });
  const forge = await startServer(forgeHandler);
  state.servers.push(openHands, forge);
  const configPath = join(dir, 'config.yaml');
  await writeFile(
    configPath,
    stringify({
      version: 1,
      forges: [
        {
          name: 'default',
          kind: defaultKind ?? 'forgejo',
          url: defaultUrl ?? forge.url,
          tokenEnv: 'DEFAULT_FORGE_TOKEN',
          webhookSecretEnv: 'DEFAULT_FORGE_WEBHOOK_SECRET',
        },
        {
          name: 'beta',
          kind: 'forgejo',
          url: 'https://beta.example',
          tokenEnv: 'BETA_FORGE_TOKEN',
          webhookSecretEnv: 'BETA_FORGE_WEBHOOK_SECRET',
        },
      ],
      forge: { kind: 'forgejo', url: forge.url, allowedRepos: ['owner/hello', 'owner/other'] },
      openHands: {
        apiUrl: openHands.url,
        agentSecretNames: ['FORGE_TOKEN', 'FORGE_URL', 'UNUSED_AGENT_SECRET'],
        routes: {
          'ai:ready': { profile: WORKER, tier: 'free' },
          'ci:success': { profile: REVIEWER, tier: 'strong', max_iterations: 60, on: 'ci_success' },
        },
        repositoryCredentials: {
          'owner/hello': { worker: 'FORGEHANDS_WORKER_TOKEN', reviewer: 'FORGEHANDS_REVIEWER_TOKEN' },
        },
      },
      repositoryInstances,
      workspace: { directory: join(dir, 'workspace') },
    }),
  );
  const services = createForgeHandsServices(
    env({
      FORGEHANDS_CONFIG_FILE: configPath,
      OPENHANDS_API_KEY: OPENHANDS_KEY_CANARY,
      FORGE_TOKEN: FORGE_TOKEN_CANARY,
      FORGE_WEBHOOK_SECRET: WEBHOOK_CANARY,
      FORGE_URL: forge.url,
      OPENHANDS_API_URL: openHands.url,
      DATA_FILE: join(dir, 'deliveries.json'),
      JOBS_FILE: join(dir, 'jobs.json'),
      WORKSPACE_DIR: join(dir, 'workspace'),
      TICKET_PREFLIGHT: '0',
      FORGEHANDS_WORKER_TOKEN: WORKER_CANARY,
      FORGEHANDS_REVIEWER_TOKEN: REVIEWER_CANARY,
      FORGEHANDS_OTHER_TOKEN: OTHER_CANARY,
      UNUSED_AGENT_SECRET: UNUSED_AGENT_CANARY,
      CONTROL_TOKEN: CONTROL_CANARY,
      DEFAULT_FORGE_TOKEN: DEFAULT_FORGE_TOKEN_CANARY,
      DEFAULT_FORGE_WEBHOOK_SECRET: DEFAULT_FORGE_WEBHOOK_CANARY,
      BETA_FORGE_TOKEN: BETA_FORGE_TOKEN_CANARY,
      BETA_FORGE_WEBHOOK_SECRET: BETA_FORGE_WEBHOOK_CANARY,
    }),
  );
  state.services = services;
  const logs = [];
  services.logger.error = (...parts) => logs.push(parts.join(' '));
  services.logger.log = () => {};
  const dispatcher = registerDispatcher(services.scope);
  return { services, dispatcher, logs, state, dir, forge, openHands };
}

const postsToOpenHands = (state) =>
  state.openHandsRequests
    .filter((request) => request.method === 'POST' && request.path === '/api/conversations')
    .map((request) => JSON.parse(request.body));

const forbiddenEnrolledSecrets = [
  FORGE_TOKEN_CANARY,
  UNUSED_AGENT_CANARY,
  CONTROL_CANARY,
  OPENHANDS_KEY_CANARY,
  WEBHOOK_CANARY,
  DEFAULT_FORGE_TOKEN_CANARY,
  DEFAULT_FORGE_WEBHOOK_CANARY,
  BETA_FORGE_TOKEN_CANARY,
  BETA_FORGE_WEBHOOK_CANARY,
];

test('composed enrolled worker and reviewer POSTs carry only their role secrets and the trusted clone target', async (t) => {
  const fixture = await mountedFixture(t);
  const untrustedClone = 'https://untrusted-clone.example/owner/hello.git';
  const workerEvent = event('ai:ready', 1, {
    repository: { full_name: 'owner/hello', clone_url: untrustedClone, default_branch: 'main' },
  });
  assert.equal((await fixture.dispatcher.enqueue(workerEvent, { wake: false })).status, 'queued');
  assert.equal((await fixture.dispatcher.enqueue(ciEvent('success'), { wake: false })).status, 'queued');
  await fixture.dispatcher.tick();
  for (let i = 0; i < 3 && postsToOpenHands(fixture.state).length < 2; i++) await fixture.dispatcher.tick();
  const posts = postsToOpenHands(fixture.state);
  assert.equal(posts.length, 2);
  const worker = posts.find((body) => body.agent_profile_id === WORKER);
  const reviewer = posts.find((body) => body.agent_profile_id === REVIEWER);
  assert.ok(worker, 'the enrolled worker started');
  assert.ok(reviewer, 'the ordinary ci_success reviewer started');
  const boundClone = 'Work in a fresh clone of ' + fixture.forge.url + '/owner/hello.git';
  for (const [body, expectedToken, otherToken] of [
    [worker, WORKER_CANARY, REVIEWER_CANARY],
    [reviewer, REVIEWER_CANARY, WORKER_CANARY],
  ]) {
    assert.deepEqual(Object.keys(body.secrets).sort(), ['FORGEJO_TOKEN', 'FORGEJO_URL', 'GIT_CONFIG_GLOBAL']);
    assert.equal(body.secrets.FORGEJO_TOKEN.value, expectedToken);
    assert.equal(body.secrets.FORGEJO_URL.value, fixture.forge.url);
    assert.match(body.secrets.GIT_CONFIG_GLOBAL.value, GIT_CONFIG);
    const wire = JSON.stringify(body);
    assert.ok(!wire.includes(otherToken), 'neither role receives the other role credential');
    for (const forbidden of forbiddenEnrolledSecrets)
      assert.ok(!wire.includes(forbidden), 'enrolled start must not carry ' + forbidden);
    assert.ok(body.initial_message.content[0].text.includes(boundClone));
  }
  assert.notEqual(
    worker.secrets.GIT_CONFIG_GLOBAL.value,
    reviewer.secrets.GIT_CONFIG_GLOBAL.value,
    'each start gets its own Git config file',
  );
  assert.ok(!worker.initial_message.content[0].text.includes('Work in a fresh clone of ' + untrustedClone));
  assert.ok(
    !worker.initial_message.content[0].text.includes(
      'Work in a fresh clone of https://forge.example/owner/hello.git',
    ),
  );
  assert.ok(
    !reviewer.initial_message.content[0].text.includes(
      'Work in a fresh clone of https://forge.example/owner/hello.git',
    ),
  );
});

test('a mounted composition holds a start when the configured default URL does not match the active forge', async (t) => {
  const fixture = await mountedFixture(t, { defaultUrl: 'https://mismatch.example' });
  const untrustedClone = 'https://untrusted-clone.example/owner/hello.git';
  const workerEvent = event('ai:ready', 11, {
    repository: { full_name: 'owner/hello', clone_url: untrustedClone, default_branch: 'main' },
  });
  assert.equal((await fixture.dispatcher.enqueue(workerEvent, { wake: false })).status, 'queued');
  await fixture.dispatcher.tick();
  assert.equal(postsToOpenHands(fixture.state).length, 0);
  assert.ok(fixture.services.jobs.list(true).some((job) => job.status === 'queued'));
  assert.ok(
    fixture.logs.some((line) =>
      line.includes(
        'start held, repository credentials: default repository instance does not match the active forge',
      ),
    ),
  );
  assert.ok(!fixture.logs.join('\n').includes('mismatch.example'));
});

test('a mounted composition holds a start when the configured default kind does not match the active forge', async (t) => {
  const fixture = await mountedFixture(t, { defaultKind: 'gitea' });
  const workerEvent = event('ai:ready', 12);
  assert.equal((await fixture.dispatcher.enqueue(workerEvent, { wake: false })).status, 'queued');
  await fixture.dispatcher.tick();
  assert.equal(postsToOpenHands(fixture.state).length, 0);
  assert.ok(fixture.services.jobs.list(true).some((job) => job.status === 'queued'));
  assert.ok(
    fixture.logs.some((line) =>
      line.includes(
        'start held, repository credentials: default repository instance does not match the active forge',
      ),
    ),
  );
});
