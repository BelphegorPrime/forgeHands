// A broker-backed repository grant is accepted only when it proves the request's scope and an expiry still in the future.
// The fakes below are contract doubles with a fixed clock; they are not evidence that any forge supports grants.

import assert from 'node:assert/strict';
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
