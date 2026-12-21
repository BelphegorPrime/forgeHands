import assert from 'node:assert/strict';
import test from 'node:test';
import { parseReleaseRepos } from '#src/config.js';
import { parseReleaseArtifact, parseReleaseDeployment, parseReleaseFile } from '#src/release-config.js';
import { parseReleaseIntake } from '#src/runtime/config/release.js';

const ctx = { source: 'RELEASE_REPOS', repository: 'acme/app', field: 'deployment.file' } as const;
const unsafe = /must be a safe relative file path/;

test('parseReleaseFile accepts a plain file name', () => {
  assert.equal(parseReleaseFile('compose.yaml', ctx), 'compose.yaml');
});

test('parseReleaseFile accepts a nested relative path', () => {
  assert.equal(parseReleaseFile('deploy/app.yml', ctx), 'deploy/app.yml');
});

test('parseReleaseFile accepts dot-dot inside a segment but not a whole segment', () => {
  assert.equal(parseReleaseFile('a..b', ctx), 'a..b');
  assert.equal(parseReleaseFile('..foo', ctx), '..foo');
});

test('parseReleaseFile accepts a dot segment and a backslash path', () => {
  assert.equal(parseReleaseFile('./x', ctx), './x');
  assert.equal(parseReleaseFile('.\\x', ctx), '.\\x');
});

test('parseReleaseFile rejects non-strings', () => {
  assert.throws(() => parseReleaseFile(42, ctx), unsafe);
  assert.throws(() => parseReleaseFile(null, ctx), unsafe);
});

test('parseReleaseFile rejects blank and whitespace-only values', () => {
  assert.throws(() => parseReleaseFile('', ctx), unsafe);
  assert.throws(() => parseReleaseFile('   ', ctx), unsafe);
});

test('parseReleaseFile rejects POSIX absolute paths', () => {
  assert.throws(() => parseReleaseFile('/etc/x', ctx), unsafe);
});

test('parseReleaseFile rejects Windows rooted paths', () => {
  assert.throws(() => parseReleaseFile('\\srv\\x', ctx), unsafe);
  assert.throws(() => parseReleaseFile('\\x', ctx), unsafe);
});

test('parseReleaseFile rejects Windows drive-qualified paths', () => {
  assert.throws(() => parseReleaseFile('C:file', ctx), unsafe);
  assert.throws(() => parseReleaseFile('C:\\x', ctx), unsafe);
  assert.throws(() => parseReleaseFile('C:/x', ctx), unsafe);
});

test('parseReleaseFile rejects a parent segment on either separator', () => {
  assert.throws(() => parseReleaseFile('../x', ctx), unsafe);
  assert.throws(() => parseReleaseFile('a/../b', ctx), unsafe);
  assert.throws(() => parseReleaseFile('a\\..\\b', ctx), unsafe);
  assert.throws(() => parseReleaseFile('..', ctx), unsafe);
});

test('parseReleaseFile error names the field and not the rejected input', () => {
  let message = '';
  try {
    parseReleaseFile('../secret-token-123', ctx);
  } catch (error) {
    message = (error as Error).message;
  }
  assert.match(message, /RELEASE_REPOS\[acme\/app\]\.deployment\.file: /);
  assert.ok(!message.includes('../secret-token-123'));
});

const artifactCtx = { source: 'RELEASE_REPOS', repository: 'acme/app', field: 'deployment.artifact' } as const;

test('parseReleaseArtifact accepts a container without tag_forms and omits the key', () => {
  const result = parseReleaseArtifact({ kind: 'container', image: 'ghcr.io/acme/app:1.2.3' }, artifactCtx);
  assert.deepEqual(result, { kind: 'container', image: 'ghcr.io/acme/app:1.2.3' });
  assert.equal('tagForms' in (result as object), false);
});

test('parseReleaseArtifact accepts a container with tag_forms', () => {
  assert.deepEqual(
    parseReleaseArtifact(
      { kind: 'container', image: 'ghcr.io/acme/app', tag_forms: ['v1.2.3', 'sha-abc'] },
      artifactCtx,
    ),
    { kind: 'container', image: 'ghcr.io/acme/app', tagForms: ['v1.2.3', 'sha-abc'] },
  );
});

test('parseReleaseArtifact accepts an npm package over http and https', () => {
  assert.deepEqual(
    parseReleaseArtifact({ kind: 'npm', package: '@acme/app', registry: 'https://registry.example' }, artifactCtx),
    { kind: 'npm', package: '@acme/app', registry: 'https://registry.example' },
  );
  assert.deepEqual(
    parseReleaseArtifact({ kind: 'npm', package: '@acme/app', registry: 'http://registry.example/' }, artifactCtx),
    { kind: 'npm', package: '@acme/app', registry: 'http://registry.example/' },
  );
});

test('parseReleaseArtifact preserves an absent artifact', () => {
  assert.equal(parseReleaseArtifact(undefined, artifactCtx), undefined);
});

test('parseReleaseArtifact rejects a non-object', () => {
  const objectError = /RELEASE_REPOS\[acme\/app\]\.deployment\.artifact: must be an object/;
  assert.throws(() => parseReleaseArtifact(null, artifactCtx), objectError);
  assert.throws(() => parseReleaseArtifact([], artifactCtx), objectError);
  assert.throws(() => parseReleaseArtifact('x', artifactCtx), objectError);
  assert.throws(() => parseReleaseArtifact(42, artifactCtx), objectError);
});

test('parseReleaseArtifact rejects a class instance with valid fields', () => {
  const objectError = /RELEASE_REPOS\[acme\/app\]\.deployment\.artifact: must be an object/;
  class Artifact {
    kind = 'container';
    image = 'example/app';
  }
  assert.throws(() => parseReleaseArtifact(new Artifact(), artifactCtx), objectError);
});

test('parseReleaseArtifact accepts a null-prototype plain object', () => {
  const input = Object.create(null) as Record<string, unknown>;
  input.kind = 'container';
  input.image = 'example/app';
  assert.deepEqual(parseReleaseArtifact(input, artifactCtx), { kind: 'container', image: 'example/app' });
});

test('parseReleaseArtifact rejects an unknown or missing kind without printing it', () => {
  const kindError = /RELEASE_REPOS\[acme\/app\]\.deployment\.artifact\.kind: must be "container" or "npm"/;
  assert.throws(() => parseReleaseArtifact({ kind: 'deb' }, artifactCtx), kindError);
  assert.throws(() => parseReleaseArtifact({ kind: 42 }, artifactCtx), kindError);
  assert.throws(() => parseReleaseArtifact({}, artifactCtx), kindError);
  let message = '';
  try {
    parseReleaseArtifact({ kind: 'secret-kind-123' }, artifactCtx);
  } catch (error) {
    message = (error as Error).message;
  }
  assert.ok(!message.includes('secret-kind-123'));
});

test('parseReleaseArtifact rejects a blank or non-string container image', () => {
  const imageError = /RELEASE_REPOS\[acme\/app\]\.deployment\.artifact\.image: must be a non-empty string/;
  assert.throws(() => parseReleaseArtifact({ kind: 'container', image: '' }, artifactCtx), imageError);
  assert.throws(() => parseReleaseArtifact({ kind: 'container', image: '   ' }, artifactCtx), imageError);
  assert.throws(() => parseReleaseArtifact({ kind: 'container', image: 42 }, artifactCtx), imageError);
});

test('parseReleaseArtifact rejects tag_forms that are not an array of non-blank strings', () => {
  const tagError = /RELEASE_REPOS\[acme\/app\]\.deployment\.artifact\.tag_forms: must be an array of non-empty strings/;
  assert.throws(
    () => parseReleaseArtifact({ kind: 'container', image: 'img', tag_forms: 'v1' }, artifactCtx),
    tagError,
  );
  assert.throws(
    () => parseReleaseArtifact({ kind: 'container', image: 'img', tag_forms: ['a', ''] }, artifactCtx),
    tagError,
  );
  assert.throws(
    () => parseReleaseArtifact({ kind: 'container', image: 'img', tag_forms: ['a', 1] }, artifactCtx),
    tagError,
  );
});

test('parseReleaseArtifact rejects a blank or non-string npm package', () => {
  const packageError = /RELEASE_REPOS\[acme\/app\]\.deployment\.artifact\.package: must be a non-empty string/;
  const registry = 'https://registry.example';
  assert.throws(() => parseReleaseArtifact({ kind: 'npm', package: '', registry }, artifactCtx), packageError);
  assert.throws(() => parseReleaseArtifact({ kind: 'npm', package: '  ', registry }, artifactCtx), packageError);
  assert.throws(() => parseReleaseArtifact({ kind: 'npm', package: 42, registry }, artifactCtx), packageError);
});

test('parseReleaseArtifact rejects a registry that is not an http(s) URL', () => {
  const registryError =
    /RELEASE_REPOS\[acme\/app\]\.deployment\.artifact\.registry: must be an http\(s\) URL without credentials/;
  assert.throws(
    () => parseReleaseArtifact({ kind: 'npm', package: 'pkg', registry: 'ftp://r.example' }, artifactCtx),
    registryError,
  );
  assert.throws(
    () => parseReleaseArtifact({ kind: 'npm', package: 'pkg', registry: 'not a url' }, artifactCtx),
    registryError,
  );
  assert.throws(() => parseReleaseArtifact({ kind: 'npm', package: 'pkg', registry: 42 }, artifactCtx), registryError);
});

test('parseReleaseArtifact rejects registry credentials without echoing them', () => {
  let message = '';
  try {
    parseReleaseArtifact({ kind: 'npm', package: 'pkg', registry: 'https://user:pass@r.example' }, artifactCtx);
  } catch (error) {
    message = (error as Error).message;
  }
  assert.match(
    message,
    /RELEASE_REPOS\[acme\/app\]\.deployment\.artifact\.registry: must be an http\(s\) URL without credentials/,
  );
  assert.ok(!message.includes('pass'));
});

const deploymentCtx = { source: 'RELEASE_REPOS', repository: 'acme/app', field: 'deployment' } as const;
const isRepositoryKey = (key: string) => /^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+$/.test(key);

test('parseReleaseDeployment accepts a repository, file and pin pattern', () => {
  assert.deepEqual(
    parseReleaseDeployment(
      { repository: 'acme/app', file: 'deploy/app.yml', pin_pattern: 'image: app:.*' },
      deploymentCtx,
      isRepositoryKey,
    ),
    { repository: 'acme/app', file: 'deploy/app.yml', pinPattern: 'image: app:.*' },
  );
});

test('parseReleaseDeployment accepts a GitLab subgroup repository key', () => {
  assert.deepEqual(
    parseReleaseDeployment(
      { repository: 'group/sub/app', file: 'deploy/app.yml', pin_pattern: 'image: app:.*' },
      deploymentCtx,
      isRepositoryKey,
    ),
    { repository: 'group/sub/app', file: 'deploy/app.yml', pinPattern: 'image: app:.*' },
  );
});

test('parseReleaseDeployment preserves an absent deployment', () => {
  assert.equal(parseReleaseDeployment(undefined, deploymentCtx, isRepositoryKey), undefined);
});

test('parseReleaseDeployment rejects a non-object', () => {
  const objectError = /RELEASE_REPOS\[acme\/app\]\.deployment: must be an object/;
  assert.throws(() => parseReleaseDeployment(null, deploymentCtx, isRepositoryKey), objectError);
  assert.throws(() => parseReleaseDeployment([], deploymentCtx, isRepositoryKey), objectError);
  assert.throws(() => parseReleaseDeployment('x', deploymentCtx, isRepositoryKey), objectError);
  assert.throws(() => parseReleaseDeployment(42, deploymentCtx, isRepositoryKey), objectError);
});

test('parseReleaseDeployment rejects an invalid repository key without printing it', () => {
  const repositoryError =
    /RELEASE_REPOS\[acme\/app\]\.deployment\.repository: must be a repository key such as owner\/name/;
  assert.throws(
    () => parseReleaseDeployment({ file: 'deploy/app.yml', pin_pattern: 'x' }, deploymentCtx, isRepositoryKey),
    repositoryError,
  );
  assert.throws(
    () =>
      parseReleaseDeployment(
        { repository: 'nope', file: 'deploy/app.yml', pin_pattern: 'x' },
        deploymentCtx,
        isRepositoryKey,
      ),
    repositoryError,
  );
  assert.throws(
    () =>
      parseReleaseDeployment(
        { repository: 'a b/c', file: 'deploy/app.yml', pin_pattern: 'x' },
        deploymentCtx,
        isRepositoryKey,
      ),
    repositoryError,
  );
  assert.throws(
    () =>
      parseReleaseDeployment(
        { repository: 42, file: 'deploy/app.yml', pin_pattern: 'x' },
        deploymentCtx,
        isRepositoryKey,
      ),
    repositoryError,
  );
  let message = '';
  try {
    parseReleaseDeployment(
      { repository: 'bad key secret-9', file: 'deploy/app.yml', pin_pattern: 'x' },
      deploymentCtx,
      isRepositoryKey,
    );
  } catch (error) {
    message = (error as Error).message;
  }
  assert.match(
    message,
    /RELEASE_REPOS\[acme\/app\]\.deployment\.repository: must be a repository key such as owner\/name/,
  );
  assert.ok(!message.includes('bad key secret-9'));
});

test('parseReleaseDeployment rejects unsafe file paths under the file field', () => {
  const unsafeFile = /RELEASE_REPOS\[acme\/app\]\.deployment\.file: must be a safe relative file path/;
  for (const file of ['/etc/x', 'C:file', '../x']) {
    assert.throws(
      () => parseReleaseDeployment({ repository: 'acme/app', file, pin_pattern: 'x' }, deploymentCtx, isRepositoryKey),
      unsafeFile,
    );
  }
});

test('parseReleaseDeployment rejects a blank or missing pin pattern', () => {
  const pinError = /RELEASE_REPOS\[acme\/app\]\.deployment\.pin_pattern: must be a non-empty string/;
  assert.throws(
    () =>
      parseReleaseDeployment(
        { repository: 'acme/app', file: 'deploy/app.yml', pin_pattern: '' },
        deploymentCtx,
        isRepositoryKey,
      ),
    pinError,
  );
  assert.throws(
    () =>
      parseReleaseDeployment(
        { repository: 'acme/app', file: 'deploy/app.yml', pin_pattern: '   ' },
        deploymentCtx,
        isRepositoryKey,
      ),
    pinError,
  );
  assert.throws(
    () => parseReleaseDeployment({ repository: 'acme/app', file: 'deploy/app.yml' }, deploymentCtx, isRepositoryKey),
    pinError,
  );
});

const gitopsBase = {
  artifact_check: { kind: 'container', image: 'ghcr.io/acme/app' },
  deployment: { repository: 'acme/infra', file: 'deploy/app.yml', pin_pattern: 'image: ghcr.io/acme/app:{version}' },
};
const gitopsConfig = (gitops: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ 'acme/app': { ...gitopsBase, ...extra, gitops } });
const gitopsMessage = (gitops: unknown, extra?: Record<string, unknown>): string => {
  try {
    parseReleaseRepos(gitopsConfig(gitops, extra));
  } catch (error) {
    return (error as Error).message;
  }
  return '';
};

test('gitops omitted leaves outcome observation disabled', () => {
  const settings = parseReleaseRepos(JSON.stringify({ 'acme/app': { ...gitopsBase } })).get('acme/app')!;
  assert.equal('gitops' in settings, false);
  assert.equal(settings.gitops, undefined);
});

test('gitops accepts one operator-owned publisher and normalizes the login to lowercase', () => {
  const settings = parseReleaseRepos(gitopsConfig({ status_publisher: 'Status-Bot' })).get('acme/app')!;
  assert.deepEqual(settings.gitops, { statusPublisher: 'status-bot' });
});

test('gitops rejects malformed objects and unknown keys under gitops', () => {
  for (const value of [null, [], 'status-bot', 42, true]) {
    assert.match(
      gitopsMessage(value),
      /RELEASE_REPOS\[acme\/app\]\.gitops: must be an object with only status_publisher/,
    );
  }
  assert.match(
    gitopsMessage({}),
    /RELEASE_REPOS\[acme\/app\]\.gitops\.status_publisher: must be one nonempty Forge account login/,
  );
  const unknown = gitopsMessage({ status_publisher: 'status-bot', token: 'secret-value' });
  assert.match(unknown, /RELEASE_REPOS\[acme\/app\]\.gitops: unknown key; only status_publisher is allowed/);
  assert.ok(!unknown.includes('secret-value'));
});

test('gitops rejects wildcards, lists, blank and non-login publishers without echoing them', () => {
  for (const value of ['*', 'status-*', 'team/*', '?', ['status-bot'], 'bot1,bot2', 'bot1 bot2', '', '   ', 42, null]) {
    const message = gitopsMessage({ status_publisher: value });
    assert.match(
      message,
      /RELEASE_REPOS\[acme\/app\]\.gitops\.status_publisher: must be one nonempty Forge account login, not a wildcard or list/,
    );
    if (typeof value === 'string' && value.trim()) assert.ok(!message.includes(value));
  }
});

test('gitops requires both deployment and artifact_check', () => {
  assert.match(
    gitopsMessage({ status_publisher: 'status-bot' }, { deployment: undefined, artifact_check: undefined }),
    /RELEASE_REPOS\[acme\/app\]\.gitops: needs deployment and artifact_check/,
  );
  assert.match(
    gitopsMessage({ status_publisher: 'status-bot' }, { deployment: undefined }),
    /RELEASE_REPOS\[acme\/app\]\.gitops: needs deployment and artifact_check/,
  );
  assert.match(
    gitopsMessage({ status_publisher: 'status-bot' }, { artifact_check: undefined }),
    /RELEASE_REPOS\[acme\/app\]\.deployment: needs artifact_check/,
  );
});

const intake = (env: NodeJS.ProcessEnv) =>
  parseReleaseIntake(env, {
    humanLogin: null,
    forge: 'forgejo',
    allowedRepos: new Set(),
    forgeUrl: undefined,
    forgeToken: undefined,
  });

test('RELEASE_BREAKING_MAJOR_PROPOSAL is off by default and accepts only on or off', () => {
  assert.equal(intake({}).releaseBreakingMajorProposal, false);
  assert.equal(intake({ RELEASE_BREAKING_MAJOR_PROPOSAL: 'off' }).releaseBreakingMajorProposal, false);
  assert.equal(intake({ RELEASE_BREAKING_MAJOR_PROPOSAL: 'on' }).releaseBreakingMajorProposal, true);
  assert.throws(
    () => intake({ RELEASE_BREAKING_MAJOR_PROPOSAL: 'yes' }),
    /RELEASE_BREAKING_MAJOR_PROPOSAL must be on or off/,
  );
});
