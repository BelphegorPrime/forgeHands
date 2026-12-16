import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRouteTable, matchRoute } from '#src/server/router.js';

const table = createRouteTable([
  { method: 'GET', path: '/', data: 'index' },
  { method: 'GET', path: '/api/dashboard', data: 'dashboard' },
  { method: 'GET', path: '/assets/**', data: 'asset' },
]);

test('a static route matches only its exact path and the method it was added for', () => {
  assert.equal(matchRoute(table, 'GET', '/'), 'index');
  assert.equal(matchRoute(table, 'GET', '/api/dashboard'), 'dashboard');
  assert.equal(matchRoute(table, 'POST', '/api/dashboard'), undefined);
  assert.equal(matchRoute(table, undefined, '/api/dashboard'), undefined);
  assert.equal(matchRoute(table, 'GET', '/api/dashboard/'), undefined, 'a trailing slash is not the route');
  assert.equal(matchRoute(table, 'GET', '/api/dashboard/x'), undefined);
});

test('a prefix route matches the paths under its prefix and no others', () => {
  assert.equal(matchRoute(table, 'GET', '/assets/app.js'), 'asset');
  assert.equal(matchRoute(table, 'GET', '/assets/'), 'asset', 'the decoder refuses the empty name, as before');
  assert.equal(matchRoute(table, 'GET', '/assets/a/b.js'), 'asset');
  assert.equal(matchRoute(table, 'GET', '/assets'), undefined, 'without the slash the path was never an asset');
  assert.equal(matchRoute(table, 'GET', '/assetsx/app.js'), undefined);
});

test('an empty or unknown path matches nothing', () => {
  assert.equal(matchRoute(table, 'GET', ''), undefined);
  assert.equal(matchRoute(table, 'GET', '/status'), undefined);
});
