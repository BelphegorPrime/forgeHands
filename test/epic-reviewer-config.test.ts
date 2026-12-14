import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { loadConfig } from '../src/config.ts';
import { env } from './helpers/direct.ts';

const PROFILE = '11111111-1111-4111-8111-111111111111';
const FINGERPRINT = 'SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s';
const REVIEWER_KEY = 'key-secret-value';
const ENTRY = { profile: PROFILE, key_secret: 'REVIEWER_KEY', key_id: 12, fingerprint: FINGERPRINT };

function readDirect(values: Record<string, string>) {
  const config = loadConfig(env(values));
  assert.equal(config.mode, 'direct');
  return config;
}

function base(extra: Record<string, string> = {}) {
  return {
    FORGE: 'forgejo',
    ALLOWED_REPOS: 'owner/repo',
    EPIC_MANAGED_REPOS: 'owner/repo',
    REVIEWER_KEY,
    ...extra,
  };
}

function reviewers(repo: string, entry: unknown) {
  return JSON.stringify({ [repo]: entry });
}

function throwsWithoutSecret(values: Record<string, string>, pattern: RegExp) {
  assert.throws(
    () => loadConfig(env(values)),
    (error: Error) => {
      assert.match(error.message, pattern);
      assert.ok(!error.message.includes(REVIEWER_KEY), 'the error must not carry the secret value');
      return true;
    },
  );
}

test('Epic reviewers parse on Forgejo and Gitea with a lower-cased repository key and camelCase fields', () => {
  for (const forge of ['forgejo', 'gitea']) {
    const config = readDirect(base({ FORGE: forge, EPIC_REVIEWERS: reviewers(' Owner/Repo ', ENTRY) }));
    assert.deepEqual(
      config.epicReviewers,
      new Map([
        [
          'owner/repo',
          { profile: PROFILE, keySecret: 'REVIEWER_KEY', keyId: 12, fingerprint: FINGERPRINT },
        ],
      ]),
    );
  }
});

test('Epic reviewers and the metadata token are off by default', () => {
  const config = readDirect({ FORGE: 'forgejo' });
  assert.equal(config.epicReviewers.size, 0);
  assert.equal(config.epicReviewerMetadataToken, null);
  assert.equal(readDirect(base({ EPIC_REVIEWERS: '   ' })).epicReviewers.size, 0);
});

test('A managed repository without an Epic reviewers entry is accepted', () => {
  const config = readDirect(base());
  assert.equal(config.epicReviewers.size, 0);
});

test('GitLab rejects Epic reviewers at startup', () => {
  throwsWithoutSecret(
    base({ FORGE: 'gitlab', EPIC_MANAGED_REPOS: '', EPIC_REVIEWERS: reviewers('owner/repo', ENTRY) }),
    /EPIC_REVIEWERS is supported only with FORGE=forgejo or FORGE=gitea/,
  );
});

test('Epic reviewers reject invalid JSON, arrays, null and non-objects', () => {
  for (const raw of ['{', '[]', 'null', '"text"', '5']) {
    throwsWithoutSecret(base({ EPIC_REVIEWERS: raw }), /EPIC_REVIEWERS must be a JSON object/);
  }
});

test('An Epic reviewers entry must name a managed repository', () => {
  throwsWithoutSecret(
    base({ EPIC_REVIEWERS: reviewers('other/repo', ENTRY) }),
    /EPIC_REVIEWERS entry other\/repo is not in EPIC_MANAGED_REPOS/,
  );
});

test('An Epic reviewers entry needs an object with an agent profile UUID', () => {
  throwsWithoutSecret(
    base({ EPIC_REVIEWERS: reviewers('owner/repo', 5) }),
    /EPIC_REVIEWERS entry owner\/repo needs a "profile" agent profile UUID/,
  );
  throwsWithoutSecret(
    base({ EPIC_REVIEWERS: reviewers('owner/repo', { ...ENTRY, profile: 'not-a-uuid' }) }),
    /EPIC_REVIEWERS entry owner\/repo needs a "profile" agent profile UUID/,
  );
});

test('An Epic reviewers key_secret must name a set environment variable outside AGENT_SECRETS and FORGE_TOKEN', () => {
  throwsWithoutSecret(
    base({ EPIC_REVIEWERS: reviewers('owner/repo', { ...ENTRY, key_secret: 'reviewer-key' }) }),
    /EPIC_REVIEWERS entry owner\/repo has an invalid "key_secret"/,
  );
  throwsWithoutSecret(
    base({ EPIC_REVIEWERS: reviewers('owner/repo', { ...ENTRY, key_secret: 'MISSING_KEY' }) }),
    /EPIC_REVIEWERS entry owner\/repo has an invalid "key_secret"/,
  );
  throwsWithoutSecret(
    base({
      AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL,REVIEWER_KEY',
      EPIC_REVIEWERS: reviewers('owner/repo', ENTRY),
    }),
    /EPIC_REVIEWERS entry owner\/repo has an invalid "key_secret"/,
  );
  throwsWithoutSecret(
    base({ REVIEWER_KEY: 'tok-secret-value', EPIC_REVIEWERS: reviewers('owner/repo', ENTRY) }),
    /EPIC_REVIEWERS entry owner\/repo has an invalid "key_secret"/,
  );
});

test('An Epic reviewers key_id must be a positive integer', () => {
  for (const key_id of [0, -1, 1.5, '7']) {
    throwsWithoutSecret(
      base({ EPIC_REVIEWERS: reviewers('owner/repo', { ...ENTRY, key_id }) }),
      /EPIC_REVIEWERS entry owner\/repo needs a positive integer "key_id"/,
    );
  }
});

test('An Epic reviewers fingerprint must look like SHA256:<base64>', () => {
  for (const fingerprint of ['SHA256:short', 'MD5:abc', 5]) {
    throwsWithoutSecret(
      base({ EPIC_REVIEWERS: reviewers('owner/repo', { ...ENTRY, fingerprint }) }),
      /EPIC_REVIEWERS entry owner\/repo needs a "fingerprint" like SHA256:<base64>/,
    );
  }
});
