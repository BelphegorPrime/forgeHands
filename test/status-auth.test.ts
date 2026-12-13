import assert from 'node:assert/strict';
import { test } from 'node:test';
import { statusSessionCookie } from '../src/server/auth.ts';
import { decideStatusAccess } from '../src/server/status-auth.ts';

const basic = (token: string) => 'Basic ' + Buffer.from('user:' + token).toString('base64');

test('status access is closed with a status_closed 401 when no token is set and the page is not public', () => {
  const decision = decideStatusAccess({}, {});
  assert.equal(decision.allowed, false);
  if (decision.allowed) return;
  assert.equal(decision.status, 401);
  assert.equal(decision.body.error, 'status_closed');
  assert.equal(decision.headers['cache-control'], 'no-store');
  assert.equal(decision.headers['www-authenticate'], undefined);
});

test('status access is open without a token when STATUS_PUBLIC is on, and sets no cookie', () => {
  assert.deepEqual(decideStatusAccess({ statusPublic: true }, {}), { allowed: true });
});

test('status access answers 401 with a Basic challenge when the token is missing or wrong', () => {
  for (const authorization of [undefined, 'Bearer nope', basic('wrong')]) {
    const decision = decideStatusAccess({ statusToken: 'secret' }, { authorization });
    assert.equal(decision.allowed, false);
    if (decision.allowed) return;
    assert.deepEqual(decision.body, { error: 'unauthorized' });
    assert.match(decision.headers['www-authenticate'], /^Basic realm="ForgeHands"/);
  }
});

test('status access accepts a bearer token and basic auth and starts a session cookie', () => {
  const now = 1_000_000;
  for (const authorization of ['Bearer secret', basic('secret')]) {
    const decision = decideStatusAccess({ statusToken: 'secret' }, { authorization }, now);
    assert.deepEqual(decision, { allowed: true, setCookie: statusSessionCookie('secret', now, false) });
  }
});

test('status access marks the session cookie Secure behind an https proxy', () => {
  const decision = decideStatusAccess(
    { statusToken: 'secret' },
    { authorization: 'Bearer secret', forwardedProto: 'HTTPS, http' },
  );
  assert.equal(decision.allowed, true);
  if (decision.allowed) assert.match(decision.setCookie!, /; Secure$/);
});

test('status access accepts a valid session cookie without renewing it, and rejects a forged one', () => {
  const now = Date.now();
  const cookie = statusSessionCookie('secret', now).split(';')[0];
  assert.deepEqual(decideStatusAccess({ statusToken: 'secret' }, { cookie }, now), { allowed: true });
  assert.equal(decideStatusAccess({ statusToken: 'other' }, { cookie }, now).allowed, false);
});
