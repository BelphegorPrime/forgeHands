import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { parseRepositoryCredentials } from '#src/runtime/config/repository-credentials.js';
import { env } from './helpers/direct.ts';

// The webhook mode was removed: its settings must stop the start, not be ignored, and the OpenHands API is required.
test('an OPENHANDS_WEBHOOK setting stops the start and names the replacement settings', () => {
  assert.throws(
    () => loadConfig(env({ OPENHANDS_WEBHOOK_URL: 'https://openhands.example.test/v1/events/org/forgehands' })),
    /OPENHANDS_WEBHOOK_URL and OPENHANDS_WEBHOOK_SECRET belong to the webhook mode, which was removed: set OPENHANDS_API_URL/,
  );
  assert.throws(
    () => loadConfig(env({ OPENHANDS_WEBHOOK_SECRET: 'openhands-test-secret-long-enough' })),
    /webhook mode, which was removed/,
  );
});

test('a start without OPENHANDS_API_URL is refused, not run in another mode', () => {
  assert.throws(
    () => loadConfig(env({ OPENHANDS_API_URL: undefined, OPENHANDS_API_KEY: undefined })),
    /OPENHANDS_API_URL is required/,
  );
});

// Repository-role credentials: the decoder is pure, so these tests pass the file value and the environment directly. Fixture values only.
const WORKER_TOKEN = 'fixture-worker-token-0001';
const REVIEWER_TOKEN = 'fixture-reviewer-token-0002';
const MANAGED_TOKEN = 'fixture-managed-token-0003';
const credentialEnv = {
  FORGEHANDS_WORKER_TOKEN: WORKER_TOKEN,
  FORGEHANDS_REVIEWER_TOKEN: REVIEWER_TOKEN,
  FORGEHANDS_MANAGED_TOKEN: MANAGED_TOKEN,
};
const noReserved = new Map<string, readonly string[]>();

test('an absent repositoryCredentials setting decodes to no policy', () => {
  assert.equal(parseRepositoryCredentials(undefined, credentialEnv, noReserved), undefined);
});

test('a repositoryCredentials value that is null, an array or a scalar is refused', () => {
  for (const raw of [null, [], 'marcel/forgehands', 3, true]) {
    assert.throws(
      () => parseRepositoryCredentials(raw, credentialEnv, noReserved),
      /^Error: openHands\.repositoryCredentials: must be a mapping/,
    );
  }
});

test('each role resolves to its static value and omitted roles stay absent', () => {
  const policy = parseRepositoryCredentials(
    {
      'marcel/forgehands': { worker: 'FORGEHANDS_WORKER_TOKEN', reviewer: 'FORGEHANDS_REVIEWER_TOKEN' },
      'marcel/infra': { managedReviewer: 'FORGEHANDS_MANAGED_TOKEN' },
    },
    credentialEnv,
    noReserved,
  );
  assert.ok(policy);
  assert.deepEqual(policy.get('marcel/forgehands'), {
    worker: { mode: 'static', value: WORKER_TOKEN },
    reviewer: { mode: 'static', value: REVIEWER_TOKEN },
  });
  assert.deepEqual(policy.get('marcel/infra'), { managedReviewer: { mode: 'static', value: MANAGED_TOKEN } });
  assert.equal(policy.get('marcel/forgehands')?.managedReviewer, undefined);
});

test('the broker-required sentinel is kept as a mode and never looked up as a binding', () => {
  const policy = parseRepositoryCredentials({ 'marcel/brokered': { reviewer: 'broker-required' } }, {}, noReserved);
  assert.deepEqual(policy?.get('marcel/brokered'), { reviewer: { mode: 'broker-required' } });
});

test('a repository entry without roles is kept as an enrolled repository with no credentials', () => {
  const policy = parseRepositoryCredentials({ 'marcel/empty': {} }, credentialEnv, noReserved);
  assert.deepEqual(policy?.get('marcel/empty'), {});
});

test('malformed, case-variant and dot-segment repository keys are refused, not normalized', () => {
  for (const key of [
    'Marcel/forgehands',
    'marcel/ForgeHands',
    'marcel',
    'marcel/forge/hands',
    './/x',
    './repo',
    'marcel/..',
    '../repo',
    ' marcel/repo',
    'marcel/repo ',
  ]) {
    assert.throws(
      () => parseRepositoryCredentials({ [key]: { worker: 'FORGEHANDS_WORKER_TOKEN' } }, credentialEnv, noReserved),
      /^Error: openHands\.repositoryCredentials, entry 1: the key must be a lowercase owner\/repo path$/,
    );
  }
});

test('a repository entry that is not a mapping of roles is refused', () => {
  for (const entry of ['FORGEHANDS_WORKER_TOKEN', ['FORGEHANDS_WORKER_TOKEN'], null]) {
    assert.throws(
      () => parseRepositoryCredentials({ 'marcel/forgehands': entry }, credentialEnv, noReserved),
      /entry 1: the entry must be a mapping of roles/,
    );
  }
});

test('only the roles worker, reviewer, managedReviewer and reader are accepted', () => {
  assert.throws(
    () =>
      parseRepositoryCredentials(
        { 'marcel/forgehands': { owner: 'FORGEHANDS_WORKER_TOKEN' } },
        credentialEnv,
        noReserved,
      ),
    /entry 1: unknown role; the roles are worker, reviewer, managedReviewer and reader$/,
  );
});

test('a role value that is not a string is refused', () => {
  assert.throws(
    () =>
      parseRepositoryCredentials(
        { 'marcel/forgehands': { worker: ['FORGEHANDS_WORKER_TOKEN'] } },
        credentialEnv,
        noReserved,
      ),
    /, role worker: the value must be a binding name or broker-required$/,
  );
});

test('a binding name that is not uppercase is refused before the environment is read', () => {
  assert.throws(
    () =>
      parseRepositoryCredentials({ 'marcel/forgehands': { worker: 'forgehands_worker' } }, credentialEnv, noReserved),
    /role worker: the binding name must be uppercase/,
  );
});

test('a binding that is missing from the environment is refused', () => {
  assert.throws(
    () => parseRepositoryCredentials({ 'marcel/forgehands': { worker: 'FORGEHANDS_MISSING_TOKEN' } }, {}, noReserved),
    /role worker: the binding is not set in the environment$/,
  );
});

test('a binding inherited from a prototype is not resolved as a credential', () => {
  const inherited = Object.create({ FORGEHANDS_WORKER_TOKEN: WORKER_TOKEN }) as NodeJS.ProcessEnv;
  assert.throws(
    () =>
      parseRepositoryCredentials({ 'marcel/forgehands': { worker: 'FORGEHANDS_WORKER_TOKEN' } }, inherited, noReserved),
    /the binding is not set in the environment$/,
  );
});

test('a blank or whitespace-containing credential value is refused and never trimmed', () => {
  for (const value of ['', '   ', 'fixture token', ' fixture-token', 'fixture-token\n']) {
    assert.throws(
      () =>
        parseRepositoryCredentials(
          { 'marcel/forgehands': { worker: 'FORGEHANDS_WORKER_TOKEN' } },
          { FORGEHANDS_WORKER_TOKEN: value },
          noReserved,
        ),
      /the credential value is blank or contains whitespace$/,
    );
  }
});

test('a binding that names a reserved binding is refused', () => {
  const reserved = new Map([['OPENHANDS_API_KEY', ['fixture-openhands-key-0001']]]);
  assert.throws(
    () =>
      parseRepositoryCredentials(
        { 'marcel/forgehands': { worker: 'OPENHANDS_API_KEY' } },
        { OPENHANDS_API_KEY: 'fixture-openhands-key-0001' },
        reserved,
      ),
    /role worker: the binding name is reserved$/,
  );
});

test('a credential value equal to a reserved value is refused under another binding name', () => {
  const reserved = new Map([['OPENHANDS_API_KEY', ['fixture-openhands-key-0001']]]);
  assert.throws(
    () =>
      parseRepositoryCredentials(
        { 'marcel/forgehands': { worker: 'FORGEHANDS_WORKER_TOKEN' } },
        { FORGEHANDS_WORKER_TOKEN: 'fixture-openhands-key-0001' },
        reserved,
      ),
    /role worker: the credential value is reserved$/,
  );
});

test('the same static value bound under two different names or roles is refused', () => {
  assert.throws(
    () =>
      parseRepositoryCredentials(
        {
          'marcel/forgehands': { worker: 'FORGEHANDS_WORKER_TOKEN' },
          'marcel/infra': { reviewer: 'FORGEHANDS_ALIAS_TOKEN' },
        },
        { FORGEHANDS_WORKER_TOKEN: WORKER_TOKEN, FORGEHANDS_ALIAS_TOKEN: WORKER_TOKEN },
        noReserved,
      ),
    /entry 2, role reviewer: the credential value is already bound to another role$/,
  );
});

test('error messages do not echo repository keys, role names, binding names or values', () => {
  const sentinels = [
    { raw: { 'Sentinel-SECRET/repo': { worker: 'FORGEHANDS_WORKER_TOKEN' } }, env: credentialEnv },
    { raw: { 'marcel/forgehands': { SENTINEL_ROLE: 'FORGEHANDS_WORKER_TOKEN' } }, env: credentialEnv },
    { raw: { 'marcel/forgehands': { worker: 'lower_SENTINEL_BINDING' } }, env: credentialEnv },
    { raw: { 'marcel/forgehands': { worker: 'FORGEHANDS_SENTINEL_MISSING' } }, env: credentialEnv },
    {
      raw: { 'marcel/forgehands': { worker: 'FORGEHANDS_WORKER_TOKEN' } },
      env: { FORGEHANDS_WORKER_TOKEN: 'SENTINEL_VALUE one' },
    },
  ];
  for (const { raw, env } of sentinels) {
    assert.throws(
      () => parseRepositoryCredentials(raw, env, noReserved),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : '';
        assert.match(message, /^openHands\.repositoryCredentials/);
        assert.doesNotMatch(message, /SENTINEL|Sentinel|sentinel/);
        return true;
      },
    );
  }
});

// Loader wiring: the trusted file supplies the policy, the environment never does. The forge instance and the AGENT_SECRETS fixtures are
// built inline; their values are fixtures only.
const ALPHA_VALUE = 'fixture-alpha-token-0001';
const policyFile = { 'marcel/forgehands': { worker: 'FORGEHANDS_WORKER_TOKEN', reviewer: 'broker-required' } };

test('an environment variable with the policy name never enables the policy', () => {
  const values = env({
    REPOSITORY_CREDENTIALS: JSON.stringify(policyFile),
    FORGEHANDS_WORKER_TOKEN: WORKER_TOKEN,
  });
  const config = loadConfig(values, console, values);
  assert.equal(config.repositoryCredentials, undefined);
});

test('a trusted policy resolves static roles from the original environment and keeps the broker sentinel as a mode', () => {
  const values = env({ FORGEHANDS_WORKER_TOKEN: WORKER_TOKEN });
  const config = loadConfig(values, console, values, { repositoryCredentials: policyFile });
  assert.deepEqual(config.repositoryCredentials?.get('marcel/forgehands'), {
    worker: { mode: 'static', value: WORKER_TOKEN },
    reviewer: { mode: 'broker-required' },
  });
});

test('a trusted policy is refused when a role names or resolves to a custom forge instance secret', () => {
  const alpha = {
    name: 'alpha',
    kind: 'forgejo' as const,
    url: 'https://alpha.example',
    tokenEnv: 'ALPHA_TOKEN',
    webhookSecretEnv: 'ALPHA_WEBHOOK_SECRET',
    token: ALPHA_VALUE,
    webhookSecret: 'fixture-alpha-webhook-0001',
  };
  const values = env({ ALPHA_TOKEN: ALPHA_VALUE, OTHER_TOKEN: ALPHA_VALUE, ALPHA_WEBHOOK_SECRET: alpha.webhookSecret });
  const byName = { 'marcel/forgehands': { worker: 'ALPHA_TOKEN' } };
  const byValue = { 'marcel/forgehands': { worker: 'OTHER_TOKEN' } };
  assert.throws(
    () => loadConfig(values, console, values, { repositoryCredentials: byName, forgeInstances: [alpha] }),
    /openHands\.repositoryCredentials, entry 1, role worker: the binding name is reserved$/,
  );
  assert.throws(
    () => loadConfig(values, console, values, { repositoryCredentials: byValue, forgeInstances: [alpha] }),
    /openHands\.repositoryCredentials, entry 1, role worker: the credential value is reserved$/,
  );
  assert.throws(
    () => loadConfig(values, console, values, { repositoryCredentials: byValue, forgeInstances: [alpha] }),
    (error) => error instanceof Error && !error.message.includes(ALPHA_VALUE),
  );
});

test('a trusted policy is refused when a role names an AGENT_SECRETS entry', () => {
  const values = env({ AGENT_SECRETS: 'FORGE_TOKEN,CUSTOM_SECRET', CUSTOM_SECRET: 'fixture-custom-secret-0001' });
  assert.throws(
    () =>
      loadConfig(values, console, values, {
        repositoryCredentials: { 'marcel/forgehands': { worker: 'CUSTOM_SECRET' } },
      }),
    /role worker: the binding name is reserved$/,
  );
});
