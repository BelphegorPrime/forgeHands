import assert from 'node:assert/strict';
import test from 'node:test';
import { parseReleaseArtifact, parseReleaseDeployment, parseReleaseFile } from '../src/release-config.ts';

// The decoders are not exported, so each rejected field is checked through its message: the field path and the rule it names.
const ctx = { source: 'RELEASE_REPOS', repository: 'acme/app', field: 'deployment' } as const;
const artifactCtx = { ...ctx, field: 'deployment.artifact' } as const;
const isRepositoryKey = (key: string) => /^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+$/.test(key);

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  assert.fail('expected the value to be rejected');
}

test('parseReleaseFile accepts a relative path and returns it unchanged', () => {
  assert.equal(parseReleaseFile('deploy/app.yml', ctx), 'deploy/app.yml');
});

test('parseReleaseFile names the field and the safe-path rule for a non-string', () => {
  assert.equal(
    messageOf(() => parseReleaseFile(7, ctx)),
    'RELEASE_REPOS[acme/app].deployment: must be a safe relative file path',
  );
});

test('parseReleaseArtifact accepts a container and keeps its optional fields', () => {
  assert.deepEqual(
    parseReleaseArtifact(
      { kind: 'container', image: 'ghcr.io/acme/app', tag_forms: ['v1', 'sha-1'], timeout_minutes: 90 },
      artifactCtx,
    ),
    { kind: 'container', image: 'ghcr.io/acme/app', tagForms: ['v1', 'sha-1'], timeoutMinutes: 90 },
  );
});

test('parseReleaseArtifact accepts an npm package with the timeout at both bounds', () => {
  const registry = 'https://registry.example/path';
  assert.deepEqual(parseReleaseArtifact({ kind: 'npm', package: 'pkg', registry, timeout_minutes: 1 }, artifactCtx), {
    kind: 'npm',
    package: 'pkg',
    registry,
    timeoutMinutes: 1,
  });
  assert.deepEqual(
    parseReleaseArtifact({ kind: 'npm', package: 'pkg', registry, timeout_minutes: 1440 }, artifactCtx),
    {
      kind: 'npm',
      package: 'pkg',
      registry,
      timeoutMinutes: 1440,
    },
  );
});

test('parseReleaseArtifact omits timeoutMinutes and tagForms when they are absent', () => {
  const result = parseReleaseArtifact({ kind: 'container', image: 'img' }, artifactCtx) as object;
  assert.equal('timeoutMinutes' in result, false);
  assert.equal('tagForms' in result, false);
});

test('parseReleaseArtifact reports timeout_minutes for a non-integer or out-of-range value', () => {
  const timeoutError = /RELEASE_REPOS\[acme\/app\]\.deployment\.artifact\.timeout_minutes: must be a whole number/;
  for (const timeout of [0, 1441, 1.5, '60', null, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
    assert.throws(
      () => parseReleaseArtifact({ kind: 'container', image: 'img', timeout_minutes: timeout }, artifactCtx),
      timeoutError,
    );
  }
});

test('parseReleaseArtifact reports the timeout before the kind when both are wrong', () => {
  assert.match(
    messageOf(() => parseReleaseArtifact({ kind: 'deb', timeout_minutes: 0 }, artifactCtx)),
    /artifact\.timeout_minutes: /,
  );
});

test('parseReleaseArtifact reports kind for an unknown or non-string kind', () => {
  const kindError = /RELEASE_REPOS\[acme\/app\]\.deployment\.artifact\.kind: must be "container" or "npm"/;
  for (const kind of ['deb', 7, null, undefined, 'constructor']) {
    assert.throws(() => parseReleaseArtifact({ kind }, artifactCtx), kindError);
  }
});

test('parseReleaseArtifact reports image for a missing, blank or non-string image', () => {
  const imageError = /artifact\.image: must be a non-empty string/;
  for (const image of [undefined, '', ' \t ', 3, ['img']]) {
    assert.throws(() => parseReleaseArtifact({ kind: 'container', image }, artifactCtx), imageError);
  }
});

test('parseReleaseArtifact reports tag_forms for a non-array, a blank item or a non-string item', () => {
  const tagError = /artifact\.tag_forms: must be an array of non-empty strings/;
  for (const tag_forms of ['v1', null, ['a', ''], ['a', ' '], ['a', 1], [null]]) {
    assert.throws(() => parseReleaseArtifact({ kind: 'container', image: 'img', tag_forms }, artifactCtx), tagError);
  }
});

test('parseReleaseArtifact reports package for a missing, blank or non-string package', () => {
  const packageError = /artifact\.package: must be a non-empty string/;
  const registry = 'https://registry.example';
  for (const pkg of [undefined, '', '  ', 9]) {
    assert.throws(() => parseReleaseArtifact({ kind: 'npm', package: pkg, registry }, artifactCtx), packageError);
  }
});

test('parseReleaseArtifact reports registry for a non-http(s) URL, credentials or a non-string', () => {
  const registryError = /artifact\.registry: must be an http\(s\) URL without credentials/;
  for (const registry of [
    undefined,
    5,
    'ftp://r.example',
    'not a url',
    'https://user@r.example',
    'https://u:p@r.example',
  ]) {
    assert.throws(() => parseReleaseArtifact({ kind: 'npm', package: 'pkg', registry }, artifactCtx), registryError);
  }
});

test('parseReleaseArtifact reports a non-plain object as the artifact itself', () => {
  const objectError = /RELEASE_REPOS\[acme\/app\]\.deployment\.artifact: must be an object/;
  assert.throws(() => parseReleaseArtifact([{ kind: 'container', image: 'img' }], artifactCtx), objectError);
  assert.throws(() => parseReleaseArtifact(new Map(), artifactCtx), objectError);
});

test('parseReleaseDeployment accepts a repository, file and pin pattern and returns them as camel case', () => {
  assert.deepEqual(
    parseReleaseDeployment(
      { repository: 'acme/app', file: 'deploy/app.yml', pin_pattern: 'app:.*' },
      ctx,
      isRepositoryKey,
    ),
    { repository: 'acme/app', file: 'deploy/app.yml', pinPattern: 'app:.*' },
  );
});

test('parseReleaseDeployment reports repository for a key the instance does not host', () => {
  const repositoryError =
    /RELEASE_REPOS\[acme\/app\]\.deployment\.repository: must be a repository key such as owner\/name/;
  for (const repository of [undefined, 4, 'nope', 'a b/c']) {
    assert.throws(
      () => parseReleaseDeployment({ repository, file: 'a.yml', pin_pattern: 'x' }, ctx, isRepositoryKey),
      repositoryError,
    );
  }
});

test('parseReleaseDeployment reports file for any non-string or unsafe path, including a non-string', () => {
  const fileError = /RELEASE_REPOS\[acme\/app\]\.deployment\.file: must be a safe relative file path/;
  for (const file of [undefined, 4, '', '/etc/x', 'C:x', '../x', 'a\\..\\b']) {
    assert.throws(
      () => parseReleaseDeployment({ repository: 'acme/app', file, pin_pattern: 'x' }, ctx, isRepositoryKey),
      fileError,
    );
  }
});

test('parseReleaseDeployment reports pin_pattern for a missing, blank or non-string value', () => {
  const pinError = /RELEASE_REPOS\[acme\/app\]\.deployment\.pin_pattern: must be a non-empty string/;
  for (const pin_pattern of [undefined, '', '   ', 1]) {
    assert.throws(
      () => parseReleaseDeployment({ repository: 'acme/app', file: 'a.yml', pin_pattern }, ctx, isRepositoryKey),
      pinError,
    );
  }
});

test('parseReleaseDeployment reports a non-plain object as the deployment itself', () => {
  const objectError = /RELEASE_REPOS\[acme\/app\]\.deployment: must be an object/;
  class Deployment {
    repository = 'acme/app';
    file = 'a.yml';
    pin_pattern = 'x';
  }
  assert.throws(() => parseReleaseDeployment(new Deployment(), ctx, isRepositoryKey), objectError);
  assert.throws(() => parseReleaseDeployment(['acme/app'], ctx, isRepositoryKey), objectError);
});

test('release config errors never print the rejected input value', () => {
  const secret = 'secret-value-7f3a';
  const messages = [
    messageOf(() => parseReleaseFile(`../${secret}`, ctx)),
    messageOf(() => parseReleaseArtifact({ kind: secret }, artifactCtx)),
    messageOf(() => parseReleaseArtifact({ kind: 'container', image: secret, timeout_minutes: 0 }, artifactCtx)),
    messageOf(() => parseReleaseArtifact({ kind: 'container', image: 'img', tag_forms: [secret, ''] }, artifactCtx)),
    messageOf(() =>
      parseReleaseArtifact({ kind: 'npm', package: 'p', registry: `https://u:${secret}@r.example` }, artifactCtx),
    ),
    messageOf(() =>
      parseReleaseDeployment({ repository: secret, file: 'a.yml', pin_pattern: 'x' }, ctx, isRepositoryKey),
    ),
    messageOf(() =>
      parseReleaseDeployment({ repository: 'acme/app', file: `/${secret}`, pin_pattern: 'x' }, ctx, isRepositoryKey),
    ),
    messageOf(() =>
      parseReleaseDeployment({ repository: 'acme/app', file: 'a.yml', pin_pattern: 3 }, ctx, isRepositoryKey),
    ),
  ];
  for (const message of messages) assert.ok(!message.includes(secret), message);
});
