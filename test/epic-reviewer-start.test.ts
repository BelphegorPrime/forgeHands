import { test, type TestContext } from 'node:test';
import { strict as assert } from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';
import type { Config } from '../src/types.ts';
import { managedReviewerSecrets } from '../src/agent/epic-reviewer-start.ts';
import { env } from './helpers/direct.ts';

const REPO = 'owner/hello';
const PROFILE = '11111111-1111-4111-8111-111111111111';
const KEY_ENV = 'EPIC_TEST_REVIEWER_KEY';
const KEY_VALUE = 'reviewer-key-marker';
const METADATA_TOKEN = 'metadata-token-marker';
const AGENT_SECRET_VALUE = 'agent-secret-marker';
const FORGE_TOKEN_VALUE = 'tok-secret-value'; // the env() default for FORGE_TOKEN
const GIT_CONFIG_GLOBAL = '/tmp/epic-reviewer-gitconfig';
const FINGERPRINT = 'SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s';

// The reviewer key value must be set while the config is parsed; it is restored when the test ends.
function reviewerKey(t: TestContext) {
  const previous = process.env[KEY_ENV];
  process.env[KEY_ENV] = KEY_VALUE;
  t.after(() => {
    if (previous === undefined) delete process.env[KEY_ENV];
    else process.env[KEY_ENV] = previous;
  });
}

function configure(t: TestContext, extra: Record<string, string> = {}): Config {
  reviewerKey(t);
  return loadConfig(
    env({
      EPIC_MANAGED_REPOS: REPO,
      EPIC_REVIEWERS: JSON.stringify({
        [REPO]: { profile: PROFILE, key_secret: KEY_ENV, key_id: 12, fingerprint: FINGERPRINT },
      }),
      EPIC_REVIEWER_METADATA_TOKEN: METADATA_TOKEN,
      [KEY_ENV]: KEY_VALUE,
      AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL,EXTRA_AGENT_SECRET',
      EXTRA_AGENT_SECRET: AGENT_SECRET_VALUE,
      ...extra,
    }),
  );
}

test('the allowlist has exactly the reviewer key, the forge url and the git config', (t) => {
  const config = configure(t);
  const secrets = managedReviewerSecrets(config, REPO, GIT_CONFIG_GLOBAL);
  assert.ok(secrets);
  assert.deepEqual(Object.keys(secrets).sort(), ['EPIC_REVIEWER_SSH_KEY', 'FORGEJO_URL', 'GIT_CONFIG_GLOBAL'].sort());
  assert.equal(secrets.EPIC_REVIEWER_SSH_KEY, KEY_VALUE);
  assert.equal(secrets.FORGEJO_URL, 'https://forge.example');
  assert.equal(secrets.GIT_CONFIG_GLOBAL, GIT_CONFIG_GLOBAL);
});

test('the allowlist carries no forge token, metadata token or agent secret', (t) => {
  const config = configure(t);
  const secrets = managedReviewerSecrets(config, REPO, GIT_CONFIG_GLOBAL);
  assert.ok(secrets);
  const serialized = JSON.stringify(secrets);
  for (const secret of [FORGE_TOKEN_VALUE, METADATA_TOKEN, AGENT_SECRET_VALUE]) {
    assert.ok(!serialized.includes(secret), 'the allowlist must not carry ' + secret);
  }
  assert.equal(secrets.FORGE_TOKEN, undefined);
  assert.equal(secrets.FORGEJO_TOKEN, undefined);
});

test('a config without a forge url omits FORGEJO_URL and keeps the two other keys', (t) => {
  const config = configure(t, { FORGE_URL: '', AGENT_SECRETS: 'FORGE_TOKEN,EXTRA_AGENT_SECRET' });
  const secrets = managedReviewerSecrets(config, REPO, GIT_CONFIG_GLOBAL);
  assert.ok(secrets);
  assert.deepEqual(Object.keys(secrets).sort(), ['EPIC_REVIEWER_SSH_KEY', 'GIT_CONFIG_GLOBAL'].sort());
  assert.equal(secrets.EPIC_REVIEWER_SSH_KEY, KEY_VALUE);
  assert.equal(secrets.GIT_CONFIG_GLOBAL, GIT_CONFIG_GLOBAL);
});

test('an unknown repository has no allowlist', (t) => {
  const config = configure(t);
  assert.equal(managedReviewerSecrets(config, 'owner/other', GIT_CONFIG_GLOBAL), null);
});

test('an unset reviewer key has no allowlist', (t) => {
  const config = configure(t);
  delete process.env[KEY_ENV];
  assert.equal(managedReviewerSecrets(config, REPO, GIT_CONFIG_GLOBAL), null);
});
