// @ts-nocheck -- the start-path tests share the loose fixtures of test/helpers/direct.ts (ctx is untyped); the unit tests above are plain.
// A broker-backed repository grant is accepted only when it proves the request's scope and an expiry still in the future.
// The fakes below are contract doubles with a fixed clock; they are not evidence that any forge supports grants.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { enrolledStartSecrets } from '#src/agent/epic-reviewer-start.js';
import {
  acquireRepositoryGrant,
  grantRefusal,
  type RepositoryGrant,
  type RepositoryGrantBroker,
  type RepositoryGrantBrokers,
  type RepositoryGrantRequest,
} from '#src/agent/repository-grant.js';
import { loadConfig } from '#src/config.js';
import { parseRepositoryCredentials } from '#src/runtime/config/repository-credentials.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import { ctx, env, event, fakeApi, starts } from './helpers/direct.ts';

const NOW = Date.parse('2026-12-21T10:00:00Z');
const CREDENTIAL = 'canary-grant-credential-4c9e2a';
const request: RepositoryGrantRequest = { instance: 'forge-a', repository: 'owner/private', role: 'worker' };

function grantFor(overrides: Partial<RepositoryGrant> = {}): RepositoryGrant {
  return {
    id: 'grant-1',
    credential: CREDENTIAL,
    scope: { repository: 'owner/private', role: 'worker' },
    expiresAt: NOW + 60_000,
    ...overrides,
  };
}

// A broker that returns one grant and records what it was asked and revoked.
function fakeBroker(grant: unknown, options: { revokeFails?: boolean } = {}) {
  const issued: RepositoryGrantRequest[] = [];
  const revoked: string[] = [];
  const broker: RepositoryGrantBroker = {
    async issue(asked) {
      issued.push(asked);
      return grant as RepositoryGrant;
    },
    async revoke(id) {
      revoked.push(id);
      if (options.revokeFails) throw new Error('forge said ' + CREDENTIAL);
    },
  };
  return { broker, issued, revoked };
}

const brokersFor = (broker: RepositoryGrantBroker): RepositoryGrantBrokers => new Map([[request.instance, broker]]);

test('a grant from a forge instance without a broker is refused before any request', async () => {
  const logs: string[] = [];
  const result = await acquireRepositoryGrant({
    brokers: new Map(),
    request,
    now: () => NOW,
    log: (line) => logs.push(line),
  });
  assert.deepEqual(result, { ok: false, reason: 'the credential broker is not supported for this forge instance' });
  assert.deepEqual(logs, []);
});

test('a broker error refuses the grant with a fixed phrase and never echoes its text', async () => {
  const logs: string[] = [];
  const broker: RepositoryGrantBroker = {
    async issue() {
      throw new Error('upstream rejected ' + CREDENTIAL);
    },
  };
  const result = await acquireRepositoryGrant({
    brokers: brokersFor(broker),
    request,
    now: () => NOW,
    log: (line) => logs.push(line),
  });
  assert.deepEqual(result, { ok: false, reason: 'the credential broker could not issue a grant' });
  assert.equal(JSON.stringify([result, logs]).includes(CREDENTIAL), false);
});

test('a grant scoped to another repository is refused and revoked before it is used', async () => {
  const { broker, revoked } = fakeBroker(grantFor({ scope: { repository: 'owner/other', role: 'worker' } }));
  const result = await acquireRepositoryGrant({ brokers: brokersFor(broker), request, now: () => NOW, log: () => {} });
  assert.deepEqual(result, { ok: false, reason: 'the grant scope does not match the request' });
  assert.deepEqual(revoked, ['grant-1']);
});

test('a grant for another role is refused, so a worker start never takes a reviewer grant', async () => {
  const { broker, revoked } = fakeBroker(grantFor({ scope: { repository: 'owner/private', role: 'reviewer' } }));
  const result = await acquireRepositoryGrant({ brokers: brokersFor(broker), request, now: () => NOW, log: () => {} });
  assert.deepEqual(result, { ok: false, reason: 'the grant scope does not match the request' });
  assert.deepEqual(revoked, ['grant-1']);
});

test('a grant without a provider-enforced expiry is refused', () => {
  const withoutExpiry = { ...grantFor(), expiresAt: undefined };
  assert.equal(grantRefusal(withoutExpiry, request, NOW), 'the grant has no provider-enforced expiry');
  assert.equal(
    grantRefusal({ ...grantFor(), expiresAt: Number.NaN }, request, NOW),
    'the grant has no provider-enforced expiry',
  );
});

test('an expired grant is refused and revoked at the exact expiry instant', async () => {
  const { broker, revoked } = fakeBroker(grantFor({ expiresAt: NOW }));
  const result = await acquireRepositoryGrant({ brokers: brokersFor(broker), request, now: () => NOW, log: () => {} });
  assert.deepEqual(result, { ok: false, reason: 'the grant is expired' });
  assert.deepEqual(revoked, ['grant-1']);
});

test('a grant with an identifier, a credential, the request scope and a future expiry is accepted', async () => {
  const grant = grantFor();
  const { broker, issued, revoked } = fakeBroker(grant);
  const result = await acquireRepositoryGrant({ brokers: brokersFor(broker), request, now: () => NOW, log: () => {} });
  assert.deepEqual(result, { ok: true, grant });
  assert.deepEqual(issued, [request]);
  assert.deepEqual(revoked, []);
});

test('a failed revocation is logged without the credential and keeps the refusal', async () => {
  const logs: string[] = [];
  const { broker } = fakeBroker(grantFor({ expiresAt: NOW - 1 }), { revokeFails: true });
  const result = await acquireRepositoryGrant({
    brokers: brokersFor(broker),
    request,
    now: () => NOW,
    log: (line) => logs.push(line),
  });
  assert.deepEqual(result, { ok: false, reason: 'the grant is expired' });
  assert.deepEqual(logs, ['could not revoke a repository grant (grant-1); it stays bounded by its expiry']);
  assert.equal(logs.join('\n').includes(CREDENTIAL), false);
});

test('a grant accepted before a restart is refused after its expiry, so no cached credential is reused', async () => {
  const { broker } = fakeBroker(grantFor());
  const before = await acquireRepositoryGrant({ brokers: brokersFor(broker), request, now: () => NOW, log: () => {} });
  assert.equal(before.ok, true);
  // A restart keeps no grant in the ledger; a later start asks again, and a grant past its expiry is never accepted.
  assert.equal(grantRefusal(before.ok ? before.grant : undefined, request, NOW + 60_000), 'the grant is expired');
});

test('an unsupported required grant never falls back to the forge token of another identity', () => {
  const secrets = enrolledStartSecrets({
    entry: { worker: { mode: 'broker-required' } },
    role: 'worker',
    effectiveRole: 'worker',
    forgeUrl: 'https://forge.example',
    tokenName: 'FORGEJO_TOKEN',
    gitConfigGlobal: '/tmp/x.gitconfig',
  });
  assert.deepEqual(secrets, { ok: false, reason: 'the credential broker is not supported yet' });
});

// The start path: an enrolled repository whose worker role is broker-required starts with a grant of the broker of its instance.
const GRANT_INSTANCE = 'default';
const brokerPolicy = parseRepositoryCredentials({ 'owner/hello': { worker: 'broker-required' } }, {}, new Map());
const issueEvent = (number: number) => event('ai:ready', number);

// A broker that issues a grant per call with the fixed clock, and records what it was asked and revoked.
function startBroker(
  options: { issue?: (asked: RepositoryGrantRequest, index: number) => unknown; revokeFails?: boolean } = {},
) {
  const issued: RepositoryGrantRequest[] = [];
  const revoked: string[] = [];
  const broker: RepositoryGrantBroker = {
    async issue(asked) {
      issued.push(asked);
      if (options.issue) return options.issue(asked, issued.length) as RepositoryGrant;
      return {
        id: 'grant-' + issued.length,
        credential: CREDENTIAL + '-' + issued.length,
        scope: { repository: asked.repository, role: asked.role },
        expiresAt: ctx.clock + 60_000,
      } satisfies RepositoryGrant;
    },
    async revoke(id) {
      revoked.push(id);
      if (options.revokeFails) throw new Error('forge said ' + CREDENTIAL);
    },
  };
  return { broker, issued, revoked };
}

// Per-repository bindings over the configured instances, as the composition root snapshots them.
const routingSnapshot = (bindings) => ({
  bindings: new Map(Object.entries(bindings)),
  instances: new Map([
    ['default', { url: 'https://forge.example', kind: 'forgejo' }],
    ['beta', { url: 'https://beta.example', kind: 'forgejo' }],
  ]),
});
const DEFAULT_ROUTING = routingSnapshot({ 'owner/hello': 'default', 'owner/other': 'default' });

// A dispatcher over the shared fixtures with the trusted policy and the given brokers; `logs` collects what the start path logs.
async function startWith(brokers: RepositoryGrantBrokers, send = fakeApi(), routing = DEFAULT_ROUTING) {
  const logs: string[] = [];
  const logger = { error: (...parts: unknown[]) => logs.push(parts.join(' ')) };
  const config = loadConfig(env({ ALLOWED_REPOS: 'owner/hello,owner/other' }));
  config.repositoryCredentials = brokerPolicy;
  config.repositoryInstanceRouting = routing;
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const dispatcher = createDispatcher(config, jobs, send, logger, () => ctx.clock, undefined, undefined, brokers);
  return { dispatcher, jobs, logs };
}

const ledgerOf = async (jobs: JobStore) => {
  await jobs.persist(ctx.clock);
  return readFile(join(ctx.dir, 'jobs.json'), 'utf8');
};

test('an accepted broker grant starts the brokered worker with its credential and keeps the secret out of the ledger', async () => {
  const { broker, issued, revoked } = startBroker();
  const { dispatcher, jobs } = await startWith(new Map([[GRANT_INSTANCE, broker]]));
  await dispatcher.enqueue(issueEvent(1));
  await dispatcher.tick();
  const [start] = starts();
  assert.deepEqual(issued, [{ instance: GRANT_INSTANCE, repository: 'owner/hello', role: 'worker' }]);
  assert.deepEqual(Object.keys(start.body.secrets), ['FORGEJO_TOKEN', 'FORGEJO_URL', 'GIT_CONFIG_GLOBAL']);
  assert.equal(start.body.secrets.FORGEJO_TOKEN.value, CREDENTIAL + '-1');
  assert.deepEqual(revoked, []);
  assert.equal(jobs.list(true)[0].status, 'running');
  assert.equal((await ledgerOf(jobs)).includes(CREDENTIAL), false);
});

const invalidBindings = [
  {
    name: 'missing',
    routing: routingSnapshot({ 'owner/other': 'default' }),
    reason: 'repository instance binding is missing',
    forbidden: [],
  },
  {
    name: 'ambiguous',
    routing: routingSnapshot({ 'owner/hello': null }),
    reason: 'repository instance binding is ambiguous',
    forbidden: [],
  },
  {
    name: 'unknown',
    routing: routingSnapshot({ 'owner/hello': 'ghost-instance' }),
    reason: 'repository instance binding is unknown',
    forbidden: ['ghost-instance'],
  },
  {
    name: 'configured non-default',
    routing: routingSnapshot({ 'owner/hello': 'beta' }),
    reason: 'repository instance binding is not default',
    forbidden: ['beta', 'https://beta.example'],
  },
];

for (const [index, scenario] of invalidBindings.entries()) {
  test(`an enrolled brokered start is held with a ${scenario.name} repository instance binding before any broker or OpenHands request`, async () => {
    const { broker, issued, revoked } = startBroker();
    const { dispatcher, jobs, logs } = await startWith(
      new Map([[GRANT_INSTANCE, broker]]),
      fakeApi(),
      scenario.routing,
    );
    await dispatcher.enqueue(issueEvent(20 + index), { wake: false });
    await dispatcher.tick();
    assert.equal(starts().length, 0);
    assert.deepEqual(issued, []);
    assert.deepEqual(revoked, []);
    assert.ok(jobs.list(true).some((job) => job.status === 'queued'));
    const line = logs.find((entry) =>
      entry.includes('start held, repository credentials: ' + scenario.reason),
    );
    assert.ok(line, 'logs the fixed reason: ' + scenario.reason);
    for (const forbidden of scenario.forbidden)
      assert.ok(!line.includes(forbidden) && !logs.join('\n').includes(forbidden));
    assert.ok(!logs.join('\n').includes(CREDENTIAL));
  });
}

test('a brokered role with no broker for its instance is held before any request and no broker is asked', async () => {
  const { dispatcher, logs } = await startWith(new Map());
  await dispatcher.enqueue(issueEvent(2));
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.ok(logs.some((line) => line.includes('the credential broker is not supported yet')));
});

test('a refused start revokes its grant, and neither the ledger nor the log keeps the credential', async () => {
  const { broker, revoked } = startBroker();
  ctx.failStarts = true;
  const { dispatcher, jobs, logs } = await startWith(new Map([[GRANT_INSTANCE, broker]]));
  await dispatcher.enqueue(issueEvent(3));
  await dispatcher.tick();
  assert.deepEqual(revoked, ['grant-1']);
  const [job] = jobs.list(true);
  assert.equal(job.status, 'queued');
  assert.equal(job.attempts, 1);
  assert.equal(JSON.stringify(job).includes(CREDENTIAL), false);
  assert.equal(logs.join('\n').includes(CREDENTIAL), false);
  assert.equal((await ledgerOf(jobs)).includes(CREDENTIAL), false);
});

test('a failed revocation after a refused start is logged without the credential and the start stays held', async () => {
  const { broker, revoked } = startBroker({ revokeFails: true });
  ctx.failStarts = true;
  const { dispatcher, logs } = await startWith(new Map([[GRANT_INSTANCE, broker]]));
  await dispatcher.enqueue(issueEvent(4));
  await dispatcher.tick();
  assert.deepEqual(revoked, ['grant-1']);
  assert.ok(
    logs.some((line) => line.includes('could not revoke a repository grant (grant-1); it stays bounded by its expiry')),
  );
  assert.equal(logs.join('\n').includes(CREDENTIAL), false);
});

test('an ambiguous start with no answer keeps its grant to its expiry and is not revoked', async () => {
  const { broker, revoked } = startBroker();
  const silent = async (url: string, request: RequestInit) => {
    if (request.method === 'POST') throw new Error('socket hang up');
    return fakeApi()(url, request);
  };
  const { dispatcher, jobs } = await startWith(new Map([[GRANT_INSTANCE, broker]]), silent as never);
  await dispatcher.enqueue(issueEvent(5));
  await dispatcher.tick();
  assert.deepEqual(revoked, []);
  assert.equal(jobs.list(true)[0].attempts, 1);
});

test('a grant for another repository is refused and revoked before any request is sent', async () => {
  const { broker, revoked } = startBroker({
    issue: (asked) => ({
      id: 'grant-1',
      credential: CREDENTIAL,
      scope: { repository: 'owner/other', role: asked.role },
      expiresAt: ctx.clock + 60_000,
    }),
  });
  const { dispatcher, logs } = await startWith(new Map([[GRANT_INSTANCE, broker]]));
  // A held start has no retry delay, so the wake pass of enqueue would try it again: only the tick below may try it.
  await dispatcher.enqueue(issueEvent(6), { wake: false });
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.deepEqual(revoked, ['grant-1']);
  assert.ok(logs.some((line) => line.includes('the grant scope does not match the request')));
  assert.equal(logs.join('\n').includes(CREDENTIAL), false);
});

test('a broker that throws holds the start with a fixed phrase and the thrown text never reaches the log', async () => {
  const broker: RepositoryGrantBroker = {
    async issue() {
      throw new Error('upstream rejected ' + CREDENTIAL);
    },
  };
  const { dispatcher, logs } = await startWith(new Map([[GRANT_INSTANCE, broker]]));
  await dispatcher.enqueue(issueEvent(7));
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.ok(logs.some((line) => line.includes('the credential broker could not issue a grant')));
  assert.equal(logs.join('\n').includes(CREDENTIAL), false);
});

test('a restart asks the broker again and never reuses the grant of the refused start before it', async () => {
  const { broker, issued, revoked } = startBroker();
  ctx.failStarts = true;
  const first = await startWith(new Map([[GRANT_INSTANCE, broker]]));
  await first.dispatcher.enqueue(issueEvent(8));
  await first.dispatcher.tick();
  assert.deepEqual(revoked, ['grant-1']);
  await first.jobs.persist(ctx.clock);

  // The process restarts: the ledger file is the only state it reads back, and the retry is due an hour later.
  ctx.failStarts = false;
  ctx.calls = [];
  ctx.clock += 3_600_000;
  const restarted = await startWith(new Map([[GRANT_INSTANCE, broker]]));
  await restarted.dispatcher.tick();
  const [start] = starts();
  assert.equal(issued.length, 2);
  assert.equal(start.body.secrets.FORGEJO_TOKEN.value, CREDENTIAL + '-2');
  assert.equal(JSON.stringify(start.body).includes(CREDENTIAL + '-1'), false);
  assert.equal((await ledgerOf(restarted.jobs)).includes(CREDENTIAL), false);
});
