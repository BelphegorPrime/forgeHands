import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRouteTable, matchRoute } from '#src/server/router.js';

const table = createRouteTable([
  { method: 'GET', path: '/', data: 'index' },
  { method: 'GET', path: '/api/dashboard', data: 'dashboard' },
  { method: 'GET', path: '/assets/**', data: 'asset' },
]);

test('a static route matches its exact path and the method it was added for', () => {
  assert.equal(matchRoute(table, 'GET', '/'), 'index');
  assert.equal(matchRoute(table, 'GET', '/api/dashboard'), 'dashboard');
  assert.equal(matchRoute(table, 'POST', '/api/dashboard'), undefined);
  assert.equal(matchRoute(table, undefined, '/api/dashboard'), undefined);
  assert.equal(matchRoute(table, 'GET', '/api/dashboard/x'), undefined);
});

test('a static route ignores one trailing slash, as rou3 does', () => {
  assert.equal(matchRoute(table, 'GET', '/api/dashboard/'), 'dashboard');
});

test('a prefix route matches the paths under its prefix, and the bare prefix too', () => {
  assert.equal(matchRoute(table, 'GET', '/assets/app.js'), 'asset');
  assert.equal(matchRoute(table, 'GET', '/assets/a/b.js'), 'asset');
  assert.equal(matchRoute(table, 'GET', '/assets/'), 'asset');
  assert.equal(matchRoute(table, 'GET', '/assets'), 'asset');
  assert.equal(matchRoute(table, 'GET', '/assetsx/app.js'), undefined);
});

test('an unknown path matches nothing', () => {
  assert.equal(matchRoute(table, 'GET', '/status'), undefined);
});
