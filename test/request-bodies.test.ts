import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeResolveBody } from '#src/server/decision-api.js';
import { decodeControlAction, decodeLimits, resolveBody } from '#src/server/request-bodies.js';

const TOKEN = 'control-token-value-123456';

test('a control action body keeps one reason, trimmed, and at most one scope', () => {
  const ok = decodeControlAction(TOKEN)({ reason: '  Maintenance window  ' });
  assert.deepEqual(ok, { ok: true, value: { reason: 'Maintenance window' } });
  assert.equal(decodeControlAction(TOKEN)({ reason: 'x', repository: 'owner/repo' }).ok, true);
  assert.equal(decodeControlAction(TOKEN)({ reason: 'x', route: 'default' }).ok, true);
  assert.equal(decodeControlAction(TOKEN)({ reason: 'x', repository: 'owner/repo', route: 'default' }).ok, false);
});

test('a control action body refuses a missing, blank, long or control-character reason and a reason with the token', () => {
  const refused = (reason: unknown) => decodeControlAction(TOKEN)({ reason }).ok;
  assert.equal(refused(undefined), false);
  assert.equal(refused('   '), false);
  assert.equal(refused('x'.repeat(501)), false);
  assert.equal(refused('two\nlines'), false);
  assert.equal(refused('tab\there'), false);
  assert.equal(refused(`see ${TOKEN}`), false);
  assert.equal(refused('x'.repeat(500)), true);
});

test('a control action body refuses any key besides reason, repository and route', () => {
  assert.equal(decodeControlAction(TOKEN)({ reason: 'x', extra: 1 }).ok, false);
  assert.equal(decodeControlAction(TOKEN)(null).ok, false);
  assert.equal(decodeControlAction(TOKEN)([]).ok, false);
});

test('a limits body keeps only the documented fields and a whole number of minutes in range', () => {
  const base = { reason: 'Slow down', expires_in_minutes: 30 };
  assert.equal(decodeLimits(TOKEN)({ ...base, max_concurrent: 2 }).ok, true);
  assert.equal(decodeLimits(TOKEN)({ ...base, unknown_key: 1 }).ok, false);
  assert.equal(decodeLimits(TOKEN)({ reason: 'Slow down' }).ok, false, 'the minutes are required');
  assert.equal(decodeLimits(TOKEN)({ ...base, expires_in_minutes: 0 }).ok, false);
  assert.equal(decodeLimits(TOKEN)({ ...base, expires_in_minutes: 1.5 }).ok, false);
  assert.equal(decodeLimits(TOKEN)({ ...base, expires_in_minutes: '30' }).ok, false);
  assert.equal(decodeLimits(TOKEN)({ ...base, reason: `use ${TOKEN}` }).ok, false);
});

test('a resolve body has exactly its four fields with their types', () => {
  const answer = { id: 'decision-1', expectedVersion: 1, option: 'retry', reason: 'ok' };
  assert.equal(resolveBody.safeParse(answer).success, true);
  assert.equal(resolveBody.safeParse({ ...answer, option: 'merge' }).success, false);
  assert.equal(resolveBody.safeParse({ ...answer, expectedVersion: 0 }).success, false);
  assert.equal(resolveBody.safeParse({ ...answer, expectedVersion: 1.5 }).success, false);
  assert.equal(resolveBody.safeParse({ ...answer, id: '' }).success, false);
  assert.equal(resolveBody.safeParse({ ...answer, extra: true }).success, false);
  const { id: _omitted, ...missing } = answer;
  assert.equal(resolveBody.safeParse(missing).success, false);
});

test('the resolve reader keeps its codes for the schema and for the reason rules', () => {
  const body = (reason: string) => JSON.stringify({ id: 'd', expectedVersion: 1, option: 'defer', reason });
  assert.deepEqual(decodeResolveBody('{not json', []), { ok: false, error: 'invalid_json' });
  assert.deepEqual(decodeResolveBody(JSON.stringify({ id: 'd' }), []), { ok: false, error: 'invalid_request' });
  assert.deepEqual(decodeResolveBody(body('  '), []), { ok: false, error: 'invalid_request' });
  assert.deepEqual(decodeResolveBody(body('bearer abc'), []), { ok: false, error: 'reason_refused' });
  assert.equal(decodeResolveBody(body(' fine '), []).ok, true);
});
