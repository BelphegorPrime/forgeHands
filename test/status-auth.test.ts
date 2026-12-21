import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StatusSessions, statusSessionCookie } from '#src/server/auth.js';
import { decideStatusAccess } from '#src/server/status-auth.js';

const basic = (token: string) => 'Basic ' + Buffer.from('user:' + token).toString('base64');
const GEN_A = 'A'.repeat(22);
const GEN_B = 'B'.repeat(22);
const sessions = (generation: string) => new StatusSessions(() => generation);

test('status access is closed with a status_closed 401 when no token is set and the page is not public', () => {
  const decision = decideStatusAccess({}, {}, sessions(GEN_A));
  assert.equal(decision.allowed, false);
  if (decision.allowed) return;
  assert.equal(decision.status, 401);
  assert.equal(decision.body.error, 'status_closed');
  assert.equal(decision.headers['cache-control'], 'no-store');
  assert.equal(decision.headers['www-authenticate'], undefined);
});

test('status access is open without a token when STATUS_PUBLIC is on, and sets no cookie', () => {
  assert.deepEqual(decideStatusAccess({ statusPublic: true }, {}, sessions(GEN_A)), { allowed: true });
});

test('status access answers 401 with a Basic challenge when the token is missing or wrong', () => {
  for (const authorization of [undefined, 'Bearer nope', basic('wrong')]) {
    const decision = decideStatusAccess({ statusToken: 'secret' }, { authorization }, sessions(GEN_A));
    assert.equal(decision.allowed, false);
    if (decision.allowed) return;
    assert.deepEqual(decision.body, { error: 'unauthorized' });
    assert.match(decision.headers['www-authenticate'], /^Basic realm="ForgeHands"/);
  }
});

test('status access accepts a bearer token and basic auth and starts a session cookie', () => {
  const now = Date.now();
  for (const authorization of ['Bearer secret', basic('secret')]) {
    const decision = decideStatusAccess({ statusToken: 'secret' }, { authorization }, sessions(GEN_A), now);
    assert.deepEqual(decision, { allowed: true, setCookie: statusSessionCookie('secret', GEN_A, now, false) });
  }
});

test('status access marks the session cookie Secure on a TLS socket or with STATUS_COOKIE_SECURE', () => {
  const login = { authorization: 'Bearer secret' };
  const secureOf = (config: { statusCookieSecure?: boolean }, input: { tls?: boolean }) => {
    const decision = decideStatusAccess({ statusToken: 'secret', ...config }, { ...login, ...input }, sessions(GEN_A));
    assert.equal(decision.allowed, true);
    return decision.allowed && /; Secure$/.test(decision.setCookie ?? '');
  };
  assert.equal(secureOf({}, { tls: true }), true, 'a TLS socket is Secure');
  assert.equal(secureOf({ statusCookieSecure: true }, {}), true, 'the setting is Secure behind a TLS proxy');
  assert.equal(secureOf({}, {}), false, 'plain HTTP without the setting is not Secure');
  assert.equal(secureOf({ statusCookieSecure: false }, { tls: false }), false, 'no setting and no TLS is not Secure');
});

test('status access accepts a valid session cookie without renewing it, and rejects a forged one', () => {
  const now = Date.now();
  const cookie = statusSessionCookie('secret', GEN_A, now).split(';')[0];
  assert.deepEqual(decideStatusAccess({ statusToken: 'secret' }, { cookie }, sessions(GEN_A), now), { allowed: true });
  assert.equal(decideStatusAccess({ statusToken: 'other' }, { cookie }, sessions(GEN_A), now).allowed, false);
});

test('a status session issued before a revocation is refused, and a fresh login after it works', () => {
  const now = Date.now();
  const current = new StatusSessions(() => GEN_A);
  const old = statusSessionCookie('secret', current.generation, now).split(';')[0];
  assert.equal(decideStatusAccess({ statusToken: 'secret' }, { cookie: old }, current, now).allowed, true);
  current.revoke(() => GEN_B);
  assert.equal(decideStatusAccess({ statusToken: 'secret' }, { cookie: old }, current, now).allowed, false);
  const login = decideStatusAccess({ statusToken: 'secret' }, { authorization: 'Bearer secret' }, current, now);
  assert.equal(login.allowed, true);
  const cookie = login.allowed && login.setCookie ? login.setCookie.split(';')[0] : '';
  assert.deepEqual(decideStatusAccess({ statusToken: 'secret' }, { cookie }, current, now), { allowed: true });
});

test('a status session from an earlier process is refused, since every process starts a new generation', () => {
  const now = Date.now();
  const before = new StatusSessions();
  const after = new StatusSessions();
  assert.notEqual(before.generation, after.generation);
  const cookie = statusSessionCookie('secret', before.generation, now).split(';')[0];
  assert.equal(decideStatusAccess({ statusToken: 'secret' }, { cookie }, after, now).allowed, false);
});
