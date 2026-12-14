import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { loadConfig } from '../src/config.ts';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { env } from './helpers/direct.ts';

const PROFILE = '11111111-1111-4111-8111-111111111111';
const FINGERPRINT = 'SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s';
const REVIEWER_KEY = 'key-secret-value';
const METADATA_TOKEN = 'metadata-token-value';
const ENTRY = { profile: PROFILE, key_secret: 'REVIEWER_KEY', key_id: 12, fingerprint: FINGERPRINT };
const FORGE_TOKEN_VALUE = 'tok-secret-value';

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
    AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL',
    REVIEWER_KEY,
    EPIC_REVIEWER_METADATA_TOKEN: METADATA_TOKEN,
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
      assert.ok(!error.message.includes(REVIEWER_KEY), 'the error must not carry the review key value');
      assert.ok(!error.message.includes(METADATA_TOKEN), 'the error must not carry the metadata token value');
      assert.ok(!error.message.includes(FORGE_TOKEN_VALUE), 'the error must not carry the forge token value');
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

test('EPIC_REVIEWER_METADATA_TOKEN is parsed and trimmed when EPIC_REVIEWERS is set', () => {
  const config = readDirect(
    base({
      EPIC_REVIEWERS: reviewers('owner/repo', ENTRY),
      EPIC_REVIEWER_METADATA_TOKEN: '  ' + METADATA_TOKEN + '  ',
    }),
  );
  assert.equal(config.epicReviewerMetadataToken, METADATA_TOKEN);
});

test('EPIC_REVIEWER_METADATA_TOKEN is required when EPIC_REVIEWERS is non-empty', () => {
  throwsWithoutSecret(
    base({ EPIC_REVIEWERS: reviewers('owner/repo', ENTRY), EPIC_REVIEWER_METADATA_TOKEN: '' }),
    /EPIC_REVIEWER_METADATA_TOKEN is required with EPIC_REVIEWERS/,
  );
  const values = base({ EPIC_REVIEWERS: reviewers('owner/repo', ENTRY) }) as Record<string, string | undefined>;
  delete values.EPIC_REVIEWER_METADATA_TOKEN;
  throwsWithoutSecret(values as Record<string, string>, /EPIC_REVIEWER_METADATA_TOKEN is required with EPIC_REVIEWERS/);
});

test('EPIC_REVIEWER_METADATA_TOKEN must differ from FORGE_TOKEN', () => {
  throwsWithoutSecret(
    base({
      EPIC_REVIEWERS: reviewers('owner/repo', ENTRY),
      EPIC_REVIEWER_METADATA_TOKEN: FORGE_TOKEN_VALUE,
    }),
    /EPIC_REVIEWER_METADATA_TOKEN must differ from FORGE_TOKEN/,
  );
});

test('EPIC_REVIEWER_METADATA_TOKEN must differ from the reviewers key secret', () => {
  throwsWithoutSecret(
    base({
      EPIC_REVIEWERS: reviewers('owner/repo', ENTRY),
      EPIC_REVIEWER_METADATA_TOKEN: REVIEWER_KEY,
    }),
    /EPIC_REVIEWER_METADATA_TOKEN must differ from REVIEWER_KEY/,
  );
});

test('EPIC_REVIEWER_METADATA_TOKEN alone is ignored when EPIC_REVIEWERS is unset or empty', () => {
  for (const values of [
    base({ EPIC_REVIEWER_METADATA_TOKEN: METADATA_TOKEN }),
    base({ EPIC_REVIEWERS: '', EPIC_REVIEWER_METADATA_TOKEN: METADATA_TOKEN }),
    base({ EPIC_REVIEWERS: '   ', EPIC_REVIEWER_METADATA_TOKEN: METADATA_TOKEN }),
  ]) {
    const config = readDirect(values);
    assert.equal(config.epicReviewers.size, 0);
    assert.equal(config.epicReviewerMetadataToken, null);
  }
});

test('Epic reviewer secrets and metadata token are not added to agentSecrets', () => {
  const config = readDirect(
    base({
      AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL',
      EPIC_REVIEWERS: reviewers('owner/repo', ENTRY),
      EPIC_REVIEWER_METADATA_TOKEN: METADATA_TOKEN,
    }),
  );
  const entries = [...Object.entries(config.agentSecrets)].flat();
  for (const hidden of [REVIEWER_KEY, METADATA_TOKEN, 'REVIEWER_KEY', 'EPIC_REVIEWER_METADATA_TOKEN']) {
    assert.ok(!entries.includes(hidden), 'agentSecrets must not contain a reviewer secret or metadata token');
  }
});

test('secretValues masks the Epic reviewer key values and the metadata token, and keeps the old list when off', () => {
  const previous = process.env.REVIEWER_KEY;
  process.env.REVIEWER_KEY = REVIEWER_KEY;
  try {
    const on = readDirect(
      base({ EPIC_REVIEWERS: reviewers('owner/repo', ENTRY), EPIC_REVIEWER_METADATA_TOKEN: METADATA_TOKEN }),
    );
    const values = Dispatcher.prototype.secretValues.call({ config: on } as unknown as Dispatcher);
    assert.ok(values.includes(REVIEWER_KEY), 'the reviewer key value must be masked');
    assert.ok(values.includes(METADATA_TOKEN), 'the metadata token must be masked');
    assert.ok(values.includes(FORGE_TOKEN_VALUE), 'the forge token must stay masked');
  } finally {
    if (previous === undefined) delete process.env.REVIEWER_KEY;
    else process.env.REVIEWER_KEY = previous;
  }
  const off = readDirect(base({ EPIC_REVIEWERS: '', EPIC_REVIEWER_METADATA_TOKEN: '' }));
  const legacy = [...Object.values(off.agentSecrets || {}), off.forgeAccess?.token].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  assert.deepEqual(Dispatcher.prototype.secretValues.call({ config: off } as unknown as Dispatcher), legacy);
  assert.deepEqual(
    Dispatcher.prototype.secretValues.call({ config: { agentSecrets: {} } } as unknown as Dispatcher),
    [],
    'a partial config without epicReviewers must not throw',
  );
});
