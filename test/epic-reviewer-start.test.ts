// @ts-nocheck -- the scheduler path is driven with the loose direct-mode fixtures, as the other tests in test/ do.

import { strict as assert } from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { Dispatcher } from '#src/agent/dispatch.js';
import { managedReviewerSecrets } from '#src/agent/epic-reviewer-start.js';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import type { Config, DirectConfig, Job } from '#src/types.js';
import { ctx, env, event, fakeApi, starts } from './helpers/direct.ts';

const REPO = 'owner/hello';
const PROFILE = '11111111-1111-4111-8111-111111111111';
const KEY_ENV = 'EPIC_TEST_REVIEWER_KEY';
const KEY_VALUE = 'reviewer-key-marker';
const METADATA_TOKEN = 'metadata-token-marker';
const AGENT_SECRET_VALUE = 'agent-secret-marker';
const FORGE_TOKEN_VALUE = 'tok-secret-value'; // the env() default for FORGE_TOKEN
const GIT_CONFIG_GLOBAL = '/tmp/epic-reviewer-gitconfig';
const FINGERPRINT = 'SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s';

// The reviewer key value must be set while the config is parsed; it is restored when the test ends.
function reviewerKey(t: TestContext) {
  const previous = process.env[KEY_ENV];
  process.env[KEY_ENV] = KEY_VALUE;
  t.after(() => {
    if (previous === undefined) delete process.env[KEY_ENV];
    else process.env[KEY_ENV] = previous;
  });
}

function configure(t: TestContext, extra: Record<string, string> = {}): Config {
  reviewerKey(t);
  return loadConfig(
    env({
      EPIC_MANAGED_REPOS: REPO,
      EPIC_REVIEWERS: JSON.stringify({
        [REPO]: { profile: PROFILE, key_secret: KEY_ENV, key_id: 12, fingerprint: FINGERPRINT },
      }),
      EPIC_REVIEWER_METADATA_TOKEN: METADATA_TOKEN,
      [KEY_ENV]: KEY_VALUE,
      AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL,EXTRA_AGENT_SECRET',
      EXTRA_AGENT_SECRET: AGENT_SECRET_VALUE,
      ...extra,
    }),
  );
}

test('the allowlist has exactly the reviewer key, the forge url and the git config', (t) => {
  const config = configure(t);
  const secrets = managedReviewerSecrets(config, REPO, GIT_CONFIG_GLOBAL);
  assert.ok(secrets);
  assert.deepEqual(Object.keys(secrets).sort(), ['EPIC_REVIEWER_SSH_KEY', 'FORGEJO_URL', 'GIT_CONFIG_GLOBAL'].sort());
  assert.equal(secrets.EPIC_REVIEWER_SSH_KEY, KEY_VALUE);
  assert.equal(secrets.FORGEJO_URL, 'https://forge.example');
  assert.equal(secrets.GIT_CONFIG_GLOBAL, GIT_CONFIG_GLOBAL);
});

test('the allowlist carries no forge token, metadata token or agent secret', (t) => {
  const config = configure(t);
  const secrets = managedReviewerSecrets(config, REPO, GIT_CONFIG_GLOBAL);
  assert.ok(secrets);
  const serialized = JSON.stringify(secrets);
  for (const secret of [FORGE_TOKEN_VALUE, METADATA_TOKEN, AGENT_SECRET_VALUE]) {
    assert.ok(!serialized.includes(secret), 'the allowlist must not carry ' + secret);
  }
  assert.equal(secrets.FORGE_TOKEN, undefined);
  assert.equal(secrets.FORGEJO_TOKEN, undefined);
});

test('a config without a forge url omits FORGEJO_URL and keeps the two other keys', (t) => {
  const config = configure(t, { FORGE_URL: '', AGENT_SECRETS: 'FORGE_TOKEN,EXTRA_AGENT_SECRET' });
  const secrets = managedReviewerSecrets(config, REPO, GIT_CONFIG_GLOBAL);
  assert.ok(secrets);
  assert.deepEqual(Object.keys(secrets).sort(), ['EPIC_REVIEWER_SSH_KEY', 'GIT_CONFIG_GLOBAL'].sort());
  assert.equal(secrets.EPIC_REVIEWER_SSH_KEY, KEY_VALUE);
  assert.equal(secrets.GIT_CONFIG_GLOBAL, GIT_CONFIG_GLOBAL);
});

test('an unknown repository has no allowlist', (t) => {
  const config = configure(t);
  assert.equal(managedReviewerSecrets(config, 'owner/other', GIT_CONFIG_GLOBAL), null);
});

test('an unset reviewer key has no allowlist', (t) => {
  const config = configure(t);
  delete process.env[KEY_ENV];
  assert.equal(managedReviewerSecrets(config, REPO, GIT_CONFIG_GLOBAL), null);
});

// ---- Scheduler.startJob: a managed Epic review starts only with the verified reviewer allowlist

const ROUTE_PROFILE = '66666666-6666-4666-8666-666666666666';
const ROUTE_CONFIG = JSON.stringify({
  'ai:ready': { profile: ROUTE_PROFILE, tier: 'free' },
  'epic:done': { profile: ROUTE_PROFILE, tier: 'strong', max_iterations: 40, on: 'epic_done' },
});
const KEY_ID = 12;

type Recorded = { method?: string; url?: string; headers: IncomingHttpHeaders; body: string };

// A real Forgejo stand-in on 127.0.0.1 for the deploy-key metadata read.
async function forgeServer(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; requests: Recorded[] }> {
  const requests: Recorded[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      handler(req, res);
    });
  });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

function json(status: number, body: unknown) {
  return (_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
}

const key = (overrides: Record<string, unknown> = {}) => ({
  id: KEY_ID,
  read_only: true,
  fingerprint: FINGERPRINT,
  ...overrides,
});

async function setup(
  t: TestContext,
  forgeUrl: string,
  extra: Record<string, string> = {},
  patch?: (config: DirectConfig) => DirectConfig,
): Promise<{ config: DirectConfig; jobs: JobStore; dispatcher: Dispatcher; logs: string[] }> {
  const loaded = configure(t, { FORGE_URL: forgeUrl, LABEL_ROUTES: ROUTE_CONFIG, ...extra }) as DirectConfig;
  const config = patch ? patch(loaded) : loaded;
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const logs: string[] = [];
  // The reviewer key is read from the local forge of the test with the metadata token only; every other call is answered by fakeApi.
  const api = fakeApi();
  const metadataRead = (url, init) =>
    String(url).startsWith(forgeUrl) && new Headers(init?.headers).get('authorization') === 'token ' + METADATA_TOKEN;
  const dispatcher = createDispatcher(
    config,
    jobs,
    (url, init) => (metadataRead(url, init) ? fetch(url, init) : api(url, init)),
    { error: (...args: unknown[]) => logs.push(args.join(' ')) },
    () => ctx.clock,
  );
  return { config, jobs, dispatcher, logs };
}

function seedEpic(jobs: JobStore, repository = REPO, type = 'epic.done'): Job {
  const e = event('epic:done', 10, {
    type,
    epic: { children: [{ number: 11, title: 'Child' }] },
    repository: {
      full_name: repository,
      clone_url: 'https://forge.example/' + repository + '.git',
      default_branch: 'main',
    },
  });
  return jobs.add({
    key: repository + '#10:epic:done',
    label: 'epic:done',
    event: e,
    status: 'queued',
    created: ctx.clock,
  });
}

// The hold must leave the job queued, post nothing and log one line that carries no key or token.
async function held(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  expectedReason: string,
  extra: Record<string, string> = {},
  patch?: (config: DirectConfig) => DirectConfig,
): Promise<{ server: { url: string; requests: Recorded[] }; logs: string[] }> {
  const server = await forgeServer(t, handler);
  const { jobs, dispatcher, logs } = await setup(t, server.url, extra, patch);
  const job = seedEpic(jobs);
  assert.equal(await dispatcher.startJob(job, ctx.clock), false);
  assert.equal(starts().length, 0);
  assert.equal(job.status, 'queued');
  const lines = logs.filter((line) => line.includes(': managed Epic review held: '));
  assert.equal(lines.length, 1);
  assert.ok(lines[0].endsWith(': managed Epic review held: ' + expectedReason), 'got ' + lines[0]);
  for (const secret of [KEY_VALUE, METADATA_TOKEN, FORGE_TOKEN_VALUE, AGENT_SECRET_VALUE]) {
    assert.ok(!lines[0].includes(secret), 'the hold line must not carry ' + secret);
  }
  return { server, logs };
}

test('a verified reviewer key starts one managed Epic review with only the reviewer allowlist', async (t) => {
  const server = await forgeServer(t, json(200, key()));
  const { jobs, dispatcher } = await setup(t, server.url);
  const job = seedEpic(jobs);
  assert.equal(await dispatcher.startJob(job, ctx.clock), true);
  assert.equal(starts().length, 1);
  assert.equal(job.status, 'running');
  const body = starts()[0].body;
  assert.equal(body.agent_profile_id, PROFILE);
  assert.deepEqual(
    Object.keys(body.secrets).sort(),
    ['EPIC_REVIEWER_SSH_KEY', 'FORGEJO_URL', 'GIT_CONFIG_GLOBAL'].sort(),
  );
  assert.equal(body.secrets.EPIC_REVIEWER_SSH_KEY.value, KEY_VALUE);
  assert.equal(body.secrets.FORGEJO_URL.value, server.url);
  const serialized = JSON.stringify(body);
  for (const secret of [FORGE_TOKEN_VALUE, METADATA_TOKEN, AGENT_SECRET_VALUE]) {
    assert.ok(!serialized.includes(secret), 'the start body must not carry ' + secret);
  }
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0].method, 'GET');
  assert.equal(server.requests[0].url, `/api/v1/repos/${REPO}/keys/${KEY_ID}`);
  assert.equal(server.requests[0].headers.authorization, 'token ' + METADATA_TOKEN);
});

test('a managed repository with no reviewer entry stays queued', async (t) => {
  await held(t, json(200, key()), 'no reviewer configured', { EPIC_REVIEWERS: '' });
});

test('a managed review without the metadata token stays queued', async (t) => {
  await held(t, json(200, key()), 'no metadata token', {}, (config) => ({
    ...config,
    epicReviewerMetadataToken: null,
  }));
});

test('a metadata answer of 403 keeps the managed review queued', async (t) => {
  await held(t, json(403, {}), 'metadata unavailable');
});

test('a reviewer key that is not read-only keeps the managed review queued', async (t) => {
  await held(t, json(200, key({ read_only: false })), 'key not read-only');
});

test('a reviewer key with a mismatched fingerprint keeps the managed review queued', async (t) => {
  await held(t, json(200, key({ fingerprint: 'SHA256:' + 'a'.repeat(43) })), 'key mismatch');
});

// AGENT_SECRETS reaches a conversation under the forge-facing names (FORGE_TOKEN -> FORGEJO_TOKEN).
const NORMAL_SECRET_KEYS = ['EXTRA_AGENT_SECRET', 'FORGEJO_TOKEN', 'FORGEJO_URL', 'GIT_CONFIG_GLOBAL'].sort();

test('an unmanaged repository still gets the agent secrets and the route profile', async (t) => {
  const server = await forgeServer(t, json(200, key()));
  const { jobs, dispatcher } = await setup(t, server.url);
  const job = seedEpic(jobs, 'owner/other');
  assert.equal(await dispatcher.startJob(job, ctx.clock), true);
  assert.equal(starts().length, 1);
  const body = starts()[0].body;
  assert.deepEqual(Object.keys(body.secrets).sort(), NORMAL_SECRET_KEYS);
  assert.equal(body.agent_profile_id, ROUTE_PROFILE);
  assert.equal(server.requests.length, 0, 'an unmanaged repository must not read key metadata');
});

test('a non-epic job still gets the agent secrets and the route profile', async (t) => {
  const server = await forgeServer(t, json(200, key()));
  const { jobs, dispatcher } = await setup(t, server.url);
  const e = event('ai:ready', 10);
  const job = jobs.add({
    key: REPO + '#10:ai:ready',
    label: 'ai:ready',
    event: e,
    status: 'queued',
    created: ctx.clock,
  });
  assert.equal(await dispatcher.startJob(job, ctx.clock), true);
  assert.equal(starts().length, 1);
  const body = starts()[0].body;
  assert.deepEqual(Object.keys(body.secrets).sort(), NORMAL_SECRET_KEYS);
  assert.equal(body.agent_profile_id, ROUTE_PROFILE);
  assert.equal(server.requests.length, 0, 'a non-epic job must not read key metadata');
});
