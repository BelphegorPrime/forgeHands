import assert from 'node:assert/strict';
import test from 'node:test';
import { factoryOf, parseFactoryProfiles } from '#src/runtime/config/factory-profiles.js';
import { CheckRegistry, type WorkflowCheck } from '#src/runtime/extensions.js';

const fixtureCheck: WorkflowCheck = {
  id: 'fixture-check',
  version: 1,
  inputs: ['text'],
  outputs: ['verdict'],
  capabilities: [],
  timeoutMs: 1000,
  run: async () => ({ verdict: 'ok' }),
};

function registry(): CheckRegistry {
  return new CheckRegistry({ checks: [fixtureCheck] });
}

const profile = {
  id: 'standard',
  version: 2,
  allowed_tiers: ['strong', 'cheap'],
  max_iterations: 80,
  max_budget: 1.5,
  max_concurrent: 3,
  overridable: ['max_budget', 'max_concurrent', 'allowed_tiers'],
  checks: [{ id: 'fixture-check', version: 1 }],
};

test('two repositories share one factory profile and keep their own authorized overrides', () => {
  const profiles = parseFactoryProfiles(
    {
      profiles: [profile],
      factories: [
        { repository: 'Owner/Alpha', profile: 'standard', profile_version: 2, overrides: { max_budget: 0.5 } },
        { repository: 'owner/beta', profile: 'standard', overrides: { allowed_tiers: ['cheap'], max_concurrent: 1 } },
      ],
    },
    registry(),
  );
  const alpha = factoryOf(profiles, 'owner/alpha');
  const beta = factoryOf(profiles, 'owner/BETA');
  assert.equal(alpha?.limits.maxBudget, 0.5);
  assert.equal(alpha?.limits.maxIterations, 80);
  assert.deepEqual(alpha?.limits.allowedTiers, ['cheap', 'strong']);
  assert.deepEqual(beta?.limits.allowedTiers, ['cheap']);
  assert.equal(beta?.limits.maxConcurrent, 1);
  assert.equal(beta?.limits.maxBudget, 1.5);
  assert.equal(alpha?.profile, 'standard');
  assert.equal(beta?.profile, 'standard');
  assert.notEqual(alpha?.revision, beta?.revision);
  assert.equal(factoryOf(profiles, 'owner/unassigned'), undefined);
});

test('a factory revision is the same for the same profile and overrides and changes with the profile version', () => {
  const first = parseFactoryProfiles(
    { profiles: [profile], factories: [{ repository: 'a/b', profile: 'standard' }] },
    registry(),
  );
  const again = parseFactoryProfiles(
    { profiles: [profile], factories: [{ repository: 'a/b', profile: 'standard' }] },
    registry(),
  );
  const bumped = parseFactoryProfiles(
    { profiles: [{ ...profile, version: 3 }], factories: [{ repository: 'a/b', profile: 'standard' }] },
    registry(),
  );
  assert.equal(factoryOf(first, 'a/b')?.revision, factoryOf(again, 'a/b')?.revision);
  assert.notEqual(factoryOf(first, 'a/b')?.revision, factoryOf(bumped, 'a/b')?.revision);
});

test('a repository override that is not listed as overridable is refused', () => {
  const raw = {
    profiles: [{ ...profile, overridable: ['max_budget'] }],
    factories: [{ repository: 'a/b', profile: 'standard', overrides: { allowed_tiers: ['cheap'] } }],
  };
  assert.throws(() => parseFactoryProfiles(raw, registry()), /may not override allowed_tiers in profile standard/);
});

test('an override that relaxes a profile limit is refused, and a tighter one is accepted', () => {
  const raising = (overrides: Record<string, unknown>) =>
    parseFactoryProfiles(
      {
        profiles: [{ ...profile, overridable: ['max_budget', 'max_concurrent'] }],
        factories: [{ repository: 'a/b', profile: 'standard', overrides }],
      },
      registry(),
    );
  assert.throws(() => raising({ max_budget: 2 }), /may not raise max_budget above the profile/);
  assert.throws(() => raising({ max_concurrent: 4 }), /may not raise max_concurrent above the profile/);
  assert.equal(factoryOf(raising({ max_budget: 1.5 }), 'a/b')?.limits.maxBudget, 1.5);
});

test('an ambiguous assignment is refused: unknown profile, version pin mismatch, repeated repository, duplicate profile', () => {
  const r = registry();
  assert.throws(
    () => parseFactoryProfiles({ profiles: [profile], factories: [{ repository: 'a/b', profile: 'missing' }] }, r),
    /names a profile that is not defined/,
  );
  assert.throws(
    () =>
      parseFactoryProfiles(
        { profiles: [profile], factories: [{ repository: 'a/b', profile: 'standard', profile_version: 1 }] },
        r,
      ),
    /pins profile standard at version 1, but it is at 2/,
  );
  assert.throws(
    () =>
      parseFactoryProfiles(
        {
          profiles: [profile],
          factories: [
            { repository: 'a/b', profile: 'standard' },
            { repository: 'A/B', profile: 'standard' },
          ],
        },
        r,
      ),
    /assigned more than once/,
  );
  assert.throws(() => parseFactoryProfiles({ profiles: [profile, profile], factories: [] }, r), /defined twice/);
});

test('an unregistered or wrong-version check in a profile stops the parse, and an absent section means no profiles', () => {
  assert.throws(
    () =>
      parseFactoryProfiles({ profiles: [{ ...profile, checks: [{ id: 'not-built-in', version: 1 }] }] }, registry()),
    /not registered/,
  );
  assert.throws(
    () =>
      parseFactoryProfiles({ profiles: [{ ...profile, checks: [{ id: 'fixture-check', version: 9 }] }] }, registry()),
    /version 9 is not registered/,
  );
  assert.equal(parseFactoryProfiles(undefined, registry()), undefined);
});

test('a profile or factory that carries code, secrets, env values or an inheritance link is refused, so a template imports nothing', () => {
  const r = registry();
  for (const extra of [{ command: 'sh' }, { env: { TOKEN: 'x' } }, { extends: 'other' }, { secret: 'FORGE_TOKEN' }]) {
    assert.throws(() => parseFactoryProfiles({ profiles: [{ ...profile, ...extra }] }, r), /unsupported setting/);
  }
  assert.throws(
    () =>
      parseFactoryProfiles(
        { profiles: [profile], factories: [{ repository: 'a/b', profile: 'standard', env: {} }] },
        r,
      ),
    /unsupported setting: env/,
  );
  assert.throws(
    () =>
      parseFactoryProfiles(
        { profiles: [{ ...profile, checks: [{ id: 'fixture-check', version: 1, source: 'repository' }] }] },
        r,
      ),
    /unsupported setting: source/,
  );
});

test('a factory revision changes when its override changes', () => {
  const r = registry();
  const plain = parseFactoryProfiles(
    { profiles: [profile], factories: [{ repository: 'a/b', profile: 'standard' }] },
    r,
  );
  const tighter = parseFactoryProfiles(
    { profiles: [profile], factories: [{ repository: 'a/b', profile: 'standard', overrides: { max_budget: 0.5 } }] },
    r,
  );
  assert.notEqual(factoryOf(plain, 'a/b')?.revision, factoryOf(tighter, 'a/b')?.revision);
});

test('an allowed_tiers override may only narrow the list of the profile', () => {
  const withTiers = (allowed: unknown, override: unknown) =>
    factoryOf(
      parseFactoryProfiles(
        {
          profiles: [{ id: 'standard', version: 1, allowed_tiers: allowed, overridable: ['allowed_tiers'] }],
          factories: [{ repository: 'a/b', profile: 'standard', overrides: { allowed_tiers: override } }],
        },
        registry(),
      ),
      'a/b',
    )?.limits.allowedTiers;
  assert.deepEqual(withTiers(['free', 'cheap'], ['free']), ['free']);
  assert.deepEqual(
    withTiers(undefined, ['free']),
    ['free'],
    'a profile without a list allows every tier, so a list narrows it',
  );
  assert.throws(
    () => withTiers(['free', 'cheap'], ['free', 'strong']),
    /may not allow a tier that the profile does not/,
  );
  assert.throws(() => withTiers(['free'], []), /at least one tier/);
  assert.throws(() => withTiers('free', ['free']), /must be a list/);
  assert.throws(() => withTiers(['free', 'free'], ['free']), /lists a tier twice/);
  assert.throws(() => withTiers(['not a tier'], ['free']), /letters, digits/);
});

test('a profile that leaves a limit out sets none, and the order of its tiers does not change the revision', () => {
  const of = (extra: Record<string, unknown>) =>
    factoryOf(
      parseFactoryProfiles(
        { profiles: [{ id: 'p', version: 1, ...extra }], factories: [{ repository: 'a/b', profile: 'p' }] },
        registry(),
      ),
      'a/b',
    );
  assert.deepEqual(of({})?.limits, {
    allowedTiers: null,
    maxIterations: null,
    maxBudget: null,
    maxConcurrent: null,
    maxRounds: null,
    securityReview: false,
  });
  assert.equal(of({ allowed_tiers: ['free', 'cheap'] })?.revision, of({ allowed_tiers: ['cheap', 'free'] })?.revision);
});

test('max_rounds may only be lowered and security_review may only be switched on by a repository', () => {
  const limits = (profile: Record<string, unknown>, overrides: Record<string, unknown>) =>
    factoryOf(
      parseFactoryProfiles(
        {
          profiles: [{ id: 'p', version: 1, overridable: ['max_rounds', 'security_review'], ...profile }],
          factories: [{ repository: 'a/b', profile: 'p', overrides }],
        },
        registry(),
      ),
      'a/b',
    )?.limits;
  assert.equal(limits({ max_rounds: 3 }, { max_rounds: 1 })?.maxRounds, 1);
  assert.throws(() => limits({ max_rounds: 2 }, { max_rounds: 3 }), /may not raise max_rounds above the profile/);
  assert.throws(() => limits({ max_rounds: 0 }, {}), /max_rounds/);
  assert.equal(limits({}, { security_review: true })?.securityReview, true);
  assert.equal(limits({ security_review: true }, {})?.securityReview, true);
  assert.throws(() => limits({ security_review: true }, { security_review: false }), /may not switch off/);
  assert.throws(() => limits({ security_review: 'yes' }, {}), /must be true or false/);
});
