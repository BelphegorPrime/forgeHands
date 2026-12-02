import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parseReleaseRequest,
  bumpFromWord,
  stripLeadingV,
} from '../src/release/request.ts';

function ok(result: unknown): result is { ok: true } {
  return (result as { ok?: boolean }).ok === true;
}

test('each bump as title alone', () => {
  for (const bump of ['patch', 'minor', 'major', 'rc', 'final']) {
    const result = parseReleaseRequest(bump, '');
    assert.ok(ok(result));
    assert.equal(result.source, 'title');
    assert.deepEqual(result.request, { kind: 'bump', bump });
  }
});

test('release <bump> as title', () => {
  for (const bump of ['patch', 'minor', 'major', 'rc', 'final']) {
    const result = parseReleaseRequest(`release ${bump}`, '');
    assert.ok(ok(result));
    assert.equal(result.source, 'title');
    assert.deepEqual(result.request, { kind: 'bump', bump });
  }
});

test('bump <bump> as title', () => {
  const result = parseReleaseRequest('bump minor', '');
  assert.ok(ok(result));
  assert.deepEqual(result.request, { kind: 'bump', bump: 'minor' });
});

test('<bump> release as title', () => {
  const result = parseReleaseRequest('patch release', '');
  assert.ok(ok(result));
  assert.deepEqual(result.request, { kind: 'bump', bump: 'patch' });
});

test('release <version> as title', () => {
  const result = parseReleaseRequest('release 1.4.0', '');
  assert.ok(ok(result));
  assert.equal(result.source, 'title');
  assert.deepEqual(result.request, { kind: 'version', version: '1.4.0' });
});

test('release v<version> as title', () => {
  const result = parseReleaseRequest('Release v1.4.0', '');
  assert.ok(ok(result));
  assert.equal(result.source, 'title');
  assert.deepEqual(result.request, { kind: 'version', version: '1.4.0' });
});

test('uppercase and extra spaces in title', () => {
  const result = parseReleaseRequest('  MAJOR  ', '');
  assert.ok(ok(result));
  assert.deepEqual(result.request, { kind: 'bump', bump: 'major' });

  const spaced = parseReleaseRequest('RELEASE   Minor', '');
  assert.ok(ok(spaced));
  assert.deepEqual(spaced.request, { kind: 'bump', bump: 'minor' });

  const trailing = parseReleaseRequest('Patch  release.', '');
  assert.ok(ok(trailing));
  assert.deepEqual(trailing.request, { kind: 'bump', bump: 'patch' });
});

test('prerelease version title', () => {
  const result = parseReleaseRequest('release 1.4.0-rc.1', '');
  assert.ok(ok(result));
  assert.equal(result.source, 'title');
  assert.deepEqual(result.request, { kind: 'version', version: '1.4.0-rc.1' });
});

test('title wins over conflicting body', () => {
  const result = parseReleaseRequest('minor', 'release major');
  assert.ok(ok(result));
  assert.equal(result.source, 'title');
  assert.deepEqual(result.request, { kind: 'bump', bump: 'minor' });
});

test('body with version field', () => {
  const result = parseReleaseRequest('some ticket', 'version: 2.0.0');
  assert.ok(ok(result));
  assert.equal(result.source, 'body');
  assert.deepEqual(result.request, { kind: 'version', version: '2.0.0' });
});

test('body with bump field in backticks', () => {
  const result = parseReleaseRequest('some ticket', 'bump: \`major\`');
  assert.ok(ok(result));
  assert.equal(result.source, 'body');
  assert.deepEqual(result.request, { kind: 'bump', bump: 'major' });
});

test('body with bump field in bullet', () => {
  const result = parseReleaseRequest('some ticket', '- bump = patch');
  assert.ok(ok(result));
  assert.equal(result.source, 'body');
  assert.deepEqual(result.request, { kind: 'bump', bump: 'patch' });
});

test('standalone line minor in body', () => {
  const result = parseReleaseRequest('some ticket', 'minor');
  assert.ok(ok(result));
  assert.equal(result.source, 'body');
  assert.deepEqual(result.request, { kind: 'bump', bump: 'minor' });
});

test('request inside code fence is ignored', () => {
  const result = parseReleaseRequest('some ticket', '```\nrelease minor\n```');
  assert.ok(!ok(result));
  assert.equal(result.error, 'ticket needs a clear request such as `release minor` or `version: 1.4.0`');
});

test('request inside quote is ignored', () => {
  const result = parseReleaseRequest('some ticket', '> release minor');
  assert.ok(!ok(result));
  assert.equal(result.error, 'ticket needs a clear request such as `release minor` or `version: 1.4.0`');
});

test('incidental prose gives missing request error', () => {
  const result = parseReleaseRequest('Add a minor tweak to docs', 'this is a minor change');
  assert.ok(!ok(result));
  assert.equal(result.error, 'ticket needs a clear request such as `release minor` or `version: 1.4.0`');
});

test('two different requests conflict', () => {
  const result = parseReleaseRequest('some ticket', 'release minor\nversion: 2.0.0');
  assert.ok(!ok(result));
  assert.match(result.error, /requests conflict/);
  assert.match(result.error, /release minor/);
  assert.match(result.error, /version 2\.0\.0/);
});

test('same request twice counts as one', () => {
  const result = parseReleaseRequest('some ticket', 'minor\nminor');
  assert.ok(ok(result));
  assert.equal(result.source, 'body');
  assert.deepEqual(result.request, { kind: 'bump', bump: 'minor' });
});

test('bump field outside five bumps names bump field', () => {
  const result = parseReleaseRequest('some ticket', 'bump: huge');
  assert.ok(!ok(result));
  assert.match(result.error, /bump/);
});

test('empty version field names field', () => {
  const result = parseReleaseRequest('some ticket', 'version:');
  assert.ok(!ok(result));
  assert.match(result.error, /version/);
});

test('empty title and body', () => {
  const result = parseReleaseRequest('', '');
  assert.ok(!ok(result));
  assert.match(result.error, /clear request/);
});

test('title with incidental minor gives no title request', () => {
  const result = parseReleaseRequest('Add a minor tweak to docs', 'version: 1.2.3');
  assert.ok(ok(result));
  assert.equal(result.source, 'body');
  assert.deepEqual(result.request, { kind: 'version', version: '1.2.3' });
});

test('bumpFromWord maps all bumps case-insensitively', () => {
  assert.equal(bumpFromWord('patch'), 'patch');
  assert.equal(bumpFromWord('PATCH'), 'patch');
  assert.equal(bumpFromWord('minor'), 'minor');
  assert.equal(bumpFromWord('MINOR'), 'minor');
  assert.equal(bumpFromWord('major'), 'major');
  assert.equal(bumpFromWord('MAJOR'), 'major');
  assert.equal(bumpFromWord('rc'), 'rc');
  assert.equal(bumpFromWord('RC'), 'rc');
  assert.equal(bumpFromWord('final'), 'final');
  assert.equal(bumpFromWord('FINAL'), 'final');
  assert.equal(bumpFromWord('huge'), undefined);
  assert.equal(bumpFromWord(''), undefined);
});

test('stripLeadingV removes leading v', () => {
  assert.equal(stripLeadingV('v1.4.0'), '1.4.0');
  assert.equal(stripLeadingV('1.4.0'), '1.4.0');
});

test('non-string title and body give ok false', () => {
  const nonString = parseReleaseRequest(undefined as unknown as string, '');
  assert.ok(!ok(nonString));
  assert.match(nonString.error, /title/);

  const nonStringBody = parseReleaseRequest('title', null as unknown as string);
  assert.ok(!ok(nonStringBody));
  assert.match(nonStringBody.error, /body/);
});
