import assert from 'node:assert/strict';
import test from 'node:test';
import { controlRequest, parseTierOverrides, scopeBody } from '../ui/src/lib/control-client.ts';

test('dashboard builds an explicit scope and rejects ambiguous tier caps', () => {
  assert.deepEqual(scopeBody({ scope: 'repository', selector: ' owner/repo ', reason: ' deploy ' }), {
    repository: 'owner/repo',
    reason: 'deploy',
  });
  assert.deepEqual(scopeBody({ scope: 'global', selector: 'ignored', reason: 'deploy' }), { reason: 'deploy' });
  assert.equal(scopeBody({ scope: 'route', selector: '', reason: 'deploy' }), null);
  assert.equal(scopeBody({ scope: 'route', selector: 'ai:ready', reason: ' ' }), null);
  assert.deepEqual(parseTierOverrides('fast=2\nslow = 4\n'), { fast: 2, slow: 4 });
  for (const ambiguous of ['fast=2\nfast=3', '__proto__=3', 'fast=101', 'fast=0', 'fast='])
    assert.equal(parseTierOverrides(ambiguous), null);
});

test('dashboard sends credentials only in the bearer header to its fixed control routes', async () => {
  const token = 'synthetic-control-token';
  const calls: { path: string; options?: RequestInit }[] = [];
  const send: typeof fetch = async (path, options) => {
    calls.push({ path: String(path), options });
    return new Response(null, { status: 200 });
  };
  assert.equal(await controlRequest('', { kind: 'verify' }, send), 'unauthorized');
  assert.equal(await controlRequest(token, { kind: 'verify' }, send), 'ok');
  assert.equal(await controlRequest(token, { kind: 'scope', action: 'drain', body: { reason: 'deploy' } }, send), 'ok');
  assert.equal(
    await controlRequest(
      token,
      { kind: 'set', body: { reason: 'deploy', expires_in_minutes: 10, max_concurrent: 1 } },
      send,
    ),
    'ok',
  );
  assert.equal(await controlRequest(token, { kind: 'clear', body: { reason: 'verified' } }, send), 'ok');
  assert.deepEqual(
    calls.map(({ path, options }) => [path, options?.method]),
    [
      ['/api/control', 'GET'],
      ['/api/control/drain', 'POST'],
      ['/api/control/limits', 'POST'],
      ['/api/control/limits', 'DELETE'],
    ],
  );
  for (const { path, options } of calls) {
    assert.ok(!path.includes(token) && !String(options?.body).includes(token));
    assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer ' + token);
    assert.equal(options?.credentials, 'omit');
    assert.equal(options?.redirect, 'error');
    assert.equal(options?.cache, 'no-store');
  }
  assert.equal(
    await controlRequest(token, { kind: 'verify' }, async () => new Response(null, { status: 401 })),
    'unauthorized',
  );
});
