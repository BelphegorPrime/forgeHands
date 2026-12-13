import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type ResolveInput, resolveReleaseVersion } from '../../src/release/version.ts';

function resolve(title: string, tags: string[] = [], overrides: Partial<ResolveInput> = {}) {
  return resolveReleaseVersion({
    title,
    tags,
    body: '',
    tagPattern: 'v{version}',
    prereleaseIdentifier: 'rc',
    ...overrides,
  });
}

for (const [previous, versions] of [
  ['1.2.3', ['1.2.4', '1.3.0', '2.0.0', '1.2.4-rc.1', null]],
  ['1.2.3-rc.2', ['1.2.4', '1.3.0', '2.0.0', '1.2.3-rc.3', '1.2.3']],
  [null, ['0.0.1', '0.1.0', '1.0.0', '0.0.1-rc.1', null]],
] as const) {
  for (const [index, bump] of ['patch', 'minor', 'major', 'rc', 'final'].entries()) {
    test(`resolves ${bump} from ${previous ?? 'an empty tag list'}`, () => {
      const result = resolve(`release ${bump}`, previous ? [`v${previous}`] : []);
      const version = versions[index];
      if (version === null) {
        assert.equal(result.ok, false);
        assert.match(result.error, /no prerelease/i);
      } else {
        assert.deepEqual(result, { ok: true, version, tag: `v${version}`, previous });
      }
    });
  }
}

test('requires an explicit version to be strictly newer by SemVer precedence', () => {
  for (const version of ['1.2.3-rc.1', '1.2.3-rc.2']) {
    const result = resolve(`release ${version}`, ['v1.2.3-rc.2']);
    assert.equal(result.ok, false);
    assert.match(result.error, /1\.2\.3-rc\.2/);
  }
  for (const version of ['1.2.3-rc.10', '1.2.3']) {
    assert.deepEqual(resolve(`release ${version}`, ['v1.2.3-rc.2']), {
      ok: true,
      version,
      tag: `v${version}`,
      previous: '1.2.3-rc.2',
    });
  }
  assert.equal(resolve('release 1.2.3-rc.9', ['v1.2.3']).ok, false);
  assert.deepEqual(resolve('release 0.0.0'), { ok: true, version: '0.0.0', tag: 'v0.0.0', previous: null });
});

test('increments only the configured prerelease series with exactly two identifiers', () => {
  assert.deepEqual(resolve('release rc', ['v1.2.3-beta.1'], { prereleaseIdentifier: 'beta' }), {
    ok: true,
    version: '1.2.3-beta.2',
    tag: 'v1.2.3-beta.2',
    previous: '1.2.3-beta.1',
  });
  for (const tag of ['v1.2.3-alpha.1', 'v1.2.3-rc', 'v1.2.3-rc.x', 'v1.2.3-rc.1.x']) {
    const result = resolve('release rc', [tag]);
    assert.equal(result.ok, false);
    assert.ok(result.error.includes(tag));
    assert.match(result.error, /\brc\b/);
  }
});

test('matches and renders both prefix and suffix patterns', () => {
  for (const tagPattern of ['release-{version}', 'v{version}-lts']) {
    assert.deepEqual(resolve('release patch', [tagPattern.replace('{version}', '1.2.3'), 'v9.0.0'], { tagPattern }), {
      ok: true,
      version: '1.2.4',
      tag: tagPattern.replace('{version}', '1.2.4'),
      previous: '1.2.3',
    });
  }
});

test('ignores unrelated and invalid tags and selects the highest version regardless of order', () => {
  for (const [highest, lower] of [
    ['1.10.0', '1.9.0'],
    ['1.2.3', '1.2.3-rc.9'],
    ['2.0.0-rc.1', '1.9.9'],
  ]) {
    for (const versions of [
      [highest, lower],
      [lower, highest],
    ]) {
      const result = resolve('release patch', ['latest', 'v1.2', 'nightly', ...versions.map((v) => `v${v}`)]);
      assert.equal(result.ok, true);
      assert.equal(result.previous, highest);
    }
  }
});

test('uses the title before the body and accepts a body-only request', () => {
  assert.deepEqual(resolve('release minor', [], { body: 'release major' }), resolve('release minor'));
  assert.deepEqual(resolve('Prepare a release', [], { body: 'release major' }), resolve('release major'));
  assert.equal(resolve('release major').ok, true);
});

test('reports missing and conflicting requests', () => {
  const missing = resolve('Prepare a release');
  assert.equal(missing.ok, false);
  assert.match(missing.error, /clear request/);
  const conflict = resolve('Prepare a release', [], { body: 'release patch\nrelease minor' });
  assert.equal(conflict.ok, false);
  assert.match(conflict.error, /release patch.*release minor/);
});

test('rejects invalid explicit versions and bounds the version excerpt', () => {
  const long = `1.2.3+${'x'.repeat(100)}`;
  for (const text of ['1.2', '1.2.3+b', long]) {
    const result = resolve('Prepare a release', [], { body: `version: ${text}` });
    assert.equal(result.ok, false);
    assert.ok(result.error.includes(text.slice(0, 80)));
    if (text === long) assert.ok(!result.error.includes(text.slice(0, 81)));
  }
});

test('validates the pattern and single prerelease identifier before parsing the request', () => {
  const pattern = resolve('', [], { tagPattern: 'v{version}{version}', prereleaseIdentifier: '' });
  assert.equal(pattern.ok, false);
  assert.match(pattern.error, /pattern/);
  for (const prereleaseIdentifier of ['', 'rc.1', '01', 'rc_1', 'rc\n']) {
    const result = resolve('', [], { prereleaseIdentifier });
    assert.equal(result.ok, false);
    assert.match(result.error, /identifier/);
  }
  const numeric = resolve('release rc', [], { prereleaseIdentifier: '0' });
  assert.deepEqual(numeric, { ok: true, version: '0.0.1-0.1', tag: 'v0.0.1-0.1', previous: null });
});
