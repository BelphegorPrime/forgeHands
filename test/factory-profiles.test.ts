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
  tier: 'strong',
  max_iterations: 80,
  max_budget: 1.5,
  max_concurrent: 3,
  overridable: ['max_budget', 'max_concurrent', 'tier'],
  checks: [{ id: 'fixture-check', version: 1 }],
};

test('two repositories share one factory profile and keep their own authorized overrides', () => {
  const profiles = parseFactoryProfiles(
    {
      profiles: [profile],
      factories: [
        { repository: 'Owner/Alpha', profile: 'standard', profile_version: 2, overrides: { max_budget: 0.5 } },
        { repository: 'owner/beta', profile: 'standard', overrides: { tier: 'cheap', max_concurrent: 1 } },
      ],
    },
    registry(),
  );
  const alpha = factoryOf(profiles, 'owner/alpha');
  const beta = factoryOf(profiles, 'owner/BETA');
  assert.equal(alpha?.limits.maxBudget, 0.5);
  assert.equal(alpha?.limits.maxIterations, 80);
  assert.equal(alpha?.limits.tier, 'strong');
  assert.equal(beta?.limits.tier, 'cheap');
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
    factories: [{ repository: 'a/b', profile: 'standard', overrides: { tier: 'cheap' } }],
  };
  assert.throws(() => parseFactoryProfiles(raw, registry()), /may not override tier in profile standard/);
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
