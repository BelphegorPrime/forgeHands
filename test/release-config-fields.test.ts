import assert from 'node:assert/strict';
import test from 'node:test';
import { parseReleaseArtifact } from '../src/release-config.ts';

const ctx = { source: 'RELEASE_REPOS', repository: 'acme/app', field: 'deployment.artifact' } as const;
const prefix = 'RELEASE_REPOS[acme/app].deployment.artifact';

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  assert.fail('expected the value to be rejected');
}

test('parseReleaseArtifact accepts a container with tag_forms', () => {
  assert.deepEqual(
    parseReleaseArtifact({ kind: 'container', image: 'ghcr.io/acme/app', tag_forms: ['v1', 'sha-1'] }, ctx),
    { kind: 'container', image: 'ghcr.io/acme/app', tagForms: ['v1', 'sha-1'] },
  );
});

test('parseReleaseArtifact accepts a container without tag_forms and omits tagForms', () => {
  const result = parseReleaseArtifact({ kind: 'container', image: 'ghcr.io/acme/app' }, ctx);
  assert.deepEqual(result, { kind: 'container', image: 'ghcr.io/acme/app' });
  assert.equal('tagForms' in (result as object), false);
});

test('parseReleaseArtifact accepts an npm package and keeps the registry unchanged', () => {
  const registry = 'https://registry.example/';
  assert.deepEqual(parseReleaseArtifact({ kind: 'npm', package: '@acme/app', registry }, ctx), {
    kind: 'npm',
    package: '@acme/app',
    registry,
  });
});

test('parseReleaseArtifact preserves an absent artifact', () => {
  assert.equal(parseReleaseArtifact(undefined, ctx), undefined);
});

test('parseReleaseArtifact rejects a non-object', () => {
  for (const value of [null, [], 'x']) {
    assert.equal(messageOf(() => parseReleaseArtifact(value, ctx)), `${prefix}: must be an object`);
  }
});

test('parseReleaseArtifact rejects an unknown or missing kind without printing it', () => {
  const expected = `${prefix}.kind: must be "container" or "npm"`;
  assert.equal(messageOf(() => parseReleaseArtifact({ kind: 'secret-kind-123' }, ctx)), expected);
  assert.equal(messageOf(() => parseReleaseArtifact({ kind: 42 }, ctx)), expected);
  assert.equal(messageOf(() => parseReleaseArtifact({}, ctx)), expected);
  assert.ok(!messageOf(() => parseReleaseArtifact({ kind: 'secret-kind-123' }, ctx)).includes('secret-kind-123'));
});

test('parseReleaseArtifact rejects a blank or non-string container image', () => {
  const expected = `${prefix}.image: must be a non-empty string`;
  assert.equal(messageOf(() => parseReleaseArtifact({ kind: 'container', image: '' }, ctx)), expected);
  assert.equal(messageOf(() => parseReleaseArtifact({ kind: 'container', image: '   ' }, ctx)), expected);
  assert.equal(messageOf(() => parseReleaseArtifact({ kind: 'container', image: 42 }, ctx)), expected);
});

test('parseReleaseArtifact rejects tag_forms that is not an array of non-blank strings', () => {
  const expected = `${prefix}.tag_forms: must be an array of non-empty strings`;
  assert.equal(
    messageOf(() => parseReleaseArtifact({ kind: 'container', image: 'img', tag_forms: 'v1' }, ctx)),
    expected,
  );
  assert.equal(
    messageOf(() => parseReleaseArtifact({ kind: 'container', image: 'img', tag_forms: ['a', ''] }, ctx)),
    expected,
  );
});

test('parseReleaseArtifact rejects a blank npm package', () => {
  const expected = `${prefix}.package: must be a non-empty string`;
  const registry = 'https://registry.example';
  assert.equal(messageOf(() => parseReleaseArtifact({ kind: 'npm', package: '', registry }, ctx)), expected);
  assert.equal(messageOf(() => parseReleaseArtifact({ kind: 'npm', package: '   ', registry }, ctx)), expected);
});

test('parseReleaseArtifact rejects a registry that is not an http(s) URL', () => {
  const expected = `${prefix}.registry: must be an http(s) URL without credentials`;
  assert.equal(
    messageOf(() => parseReleaseArtifact({ kind: 'npm', package: 'pkg', registry: 'ftp://r.example' }, ctx)),
    expected,
  );
  assert.equal(
    messageOf(() => parseReleaseArtifact({ kind: 'npm', package: 'pkg', registry: 'not a url' }, ctx)),
    expected,
  );
});

test('parseReleaseArtifact rejects registry credentials without echoing them', () => {
  const message = messageOf(() =>
    parseReleaseArtifact({ kind: 'npm', package: 'pkg', registry: 'https://user:pass@r.example' }, ctx),
  );
  assert.equal(message, `${prefix}.registry: must be an http(s) URL without credentials`);
  assert.ok(!message.includes('pass'));
});
