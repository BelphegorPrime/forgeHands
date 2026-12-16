import assert from 'node:assert/strict';
import test from 'node:test';
import { parseReleaseDeployment } from '../src/release-config.ts';

const ctx = { source: 'RELEASE_REPOS', repository: 'acme/app', field: 'deployment' } as const;
// Local copy of the REPO syntax in src/config.ts: owner/name, with GitLab subgroup paths allowed.
const isRepositoryKey = (key: string) => /^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+$/.test(key);
const valid = { repository: 'acme/app', file: 'deploy/app.yml', pin_pattern: 'image: app:.*' };

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  assert.fail('expected the value to be rejected');
}

test('parseReleaseDeployment accepts a repository, file and pin pattern', () => {
  assert.deepEqual(parseReleaseDeployment(valid, ctx, isRepositoryKey), {
    repository: 'acme/app',
    file: 'deploy/app.yml',
    pinPattern: 'image: app:.*',
  });
});

test('parseReleaseDeployment accepts a GitLab subgroup repository path', () => {
  assert.deepEqual(parseReleaseDeployment({ ...valid, repository: 'group/sub/app' }, ctx, isRepositoryKey), {
    repository: 'group/sub/app',
    file: 'deploy/app.yml',
    pinPattern: 'image: app:.*',
  });
});

test('parseReleaseDeployment returns undefined for an absent deployment', () => {
  assert.equal(parseReleaseDeployment(undefined, ctx, isRepositoryKey), undefined);
});

test('parseReleaseDeployment rejects non-object values with the deployment field error', () => {
  const error = /RELEASE_REPOS\[acme\/app\]\.deployment: must be an object$/;
  for (const value of [null, [], 4, 'acme/app']) {
    assert.throws(() => parseReleaseDeployment(value, ctx, isRepositoryKey), error);
  }
});

test('parseReleaseDeployment rejects a missing or invalid repository key without echoing it', () => {
  const secret = 'bad key secret-9';
  for (const repository of [undefined, 'nope', 'a b/c', 7, secret]) {
    const message = messageOf(() => parseReleaseDeployment({ ...valid, repository }, ctx, isRepositoryKey));
    assert.match(message, /\.deployment\.repository: must be a repository key such as owner\/name$/);
    assert.ok(!message.includes(String(repository)), message);
    assert.ok(!message.includes(secret), message);
  }
});

test('parseReleaseDeployment rejects unsafe deployment file paths', () => {
  const error = /\.deployment\.file: must be a safe relative file path$/;
  for (const file of ['/etc/x', 'C:file', '../x', undefined, 3]) {
    assert.throws(() => parseReleaseDeployment({ ...valid, file }, ctx, isRepositoryKey), error);
  }
});

test('parseReleaseDeployment rejects a blank or missing pin_pattern', () => {
  const error = /\.deployment\.pin_pattern: must be a non-empty string$/;
  for (const pin_pattern of ['', '   ', undefined, 4]) {
    assert.throws(() => parseReleaseDeployment({ ...valid, pin_pattern }, ctx, isRepositoryKey), error);
  }
});
