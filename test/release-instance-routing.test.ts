import assert from 'node:assert/strict';
import test from 'node:test';
import { releaseRouteOf } from '#src/release/instance-routing.js';

const forge = { name: 'forge' };
const other = { name: 'other' };

test('a single configured forge instance releases every repository without a binding', () => {
  assert.deepEqual(releaseRouteOf('owner/repo', new Map([['default', forge]]), new Map()), {
    ok: true,
    instance: 'default',
    forge,
  });
});

test('a single forge instance that cannot release refuses the release instead of writing', () => {
  assert.deepEqual(releaseRouteOf('owner/repo', new Map([['default', null]]), new Map()), {
    ok: false,
    reason: 'instance_cannot_release',
  });
});

test('no forge instance at all refuses the release', () => {
  assert.deepEqual(releaseRouteOf('owner/repo', new Map(), new Map()), { ok: false, reason: 'no_forge_instance' });
});

test('with several instances a repository is routed to the instance its binding names', () => {
  const forges = new Map<string, typeof forge>([
    ['default', forge],
    ['beta', other],
  ]);
  assert.deepEqual(releaseRouteOf('owner/repo', forges, new Map([['owner/repo', 'beta']])), {
    ok: true,
    instance: 'beta',
    forge: other,
  });
});

test('with several instances the binding is matched for a mixed-case repository name', () => {
  const forges = new Map([
    ['default', forge],
    ['beta', other],
  ]);
  assert.equal(releaseRouteOf('Owner/Repo', forges, new Map([['owner/repo', 'beta']])).ok, true);
});

test('with several instances a repository without a binding is refused and never falls back to default', () => {
  const forges = new Map([
    ['default', forge],
    ['beta', other],
  ]);
  assert.deepEqual(releaseRouteOf('owner/repo', forges, new Map()), {
    ok: false,
    reason: 'repository_instance_missing',
  });
});

test('with several instances an ambiguous binding is refused and never falls back to default', () => {
  const forges = new Map([
    ['default', forge],
    ['beta', other],
  ]);
  assert.deepEqual(releaseRouteOf('owner/repo', forges, new Map([['owner/repo', null]])), {
    ok: false,
    reason: 'repository_instance_ambiguous',
  });
});

test('with several instances a binding to an unknown instance is refused and never falls back to default', () => {
  const forges = new Map([
    ['default', forge],
    ['beta', other],
  ]);
  assert.deepEqual(releaseRouteOf('owner/repo', forges, new Map([['owner/repo', 'gamma']])), {
    ok: false,
    reason: 'repository_instance_unknown',
  });
});

test('with several instances a routed instance whose client cannot release is refused clearly', () => {
  const forges = new Map<string, typeof forge | null>([
    ['default', forge],
    ['beta', null],
  ]);
  assert.deepEqual(releaseRouteOf('owner/repo', forges, new Map([['owner/repo', 'beta']])), {
    ok: false,
    reason: 'instance_cannot_release',
  });
});
