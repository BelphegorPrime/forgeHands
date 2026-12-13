import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  compareSemVer,
  formatSemVer,
  latestVersion,
  matchTag,
  parseSemVer,
  renderTag,
  splitTagPattern,
} from '../../src/release/semver.ts';

function v(major: number, minor: number, patch: number, prerelease: string[] = []) {
  return { major, minor, patch, prerelease };
}

test('parseSemVer accepts plain valid versions', () => {
  assert.deepEqual(parseSemVer('1.2.3'), v(1, 2, 3));
  assert.deepEqual(parseSemVer('0.0.0'), v(0, 0, 0));
  assert.deepEqual(parseSemVer('10.20.30'), v(10, 20, 30));
  assert.deepEqual(parseSemVer('1.0.0-alpha'), v(1, 0, 0, ['alpha']));
  assert.deepEqual(parseSemVer('1.0.0-alpha.1'), v(1, 0, 0, ['alpha', '1']));
  assert.deepEqual(parseSemVer('1.0.0-alpha.beta'), v(1, 0, 0, ['alpha', 'beta']));
  assert.deepEqual(parseSemVer('1.0.0-beta'), v(1, 0, 0, ['beta']));
  assert.deepEqual(parseSemVer('1.0.0-beta.2'), v(1, 0, 0, ['beta', '2']));
  assert.deepEqual(parseSemVer('1.0.0-beta.11'), v(1, 0, 0, ['beta', '11']));
  assert.deepEqual(parseSemVer('1.0.0-rc.1'), v(1, 0, 0, ['rc', '1']));
  assert.deepEqual(parseSemVer('1.0.0-rc.10'), v(1, 0, 0, ['rc', '10']));
  assert.deepEqual(parseSemVer('1.0.0-1'), v(1, 0, 0, ['1']));
});

test('parseSemVer returns null for leading v', () => {
  assert.equal(parseSemVer('v1.2.3'), null);
  assert.equal(parseSemVer('V1.2.3'), null);
});

test('parseSemVer returns null for build metadata', () => {
  assert.equal(parseSemVer('1.2.3+build'), null);
  assert.equal(parseSemVer('1.2.3+abc.1'), null);
});

test('parseSemVer returns null for leading zeros in core components', () => {
  assert.equal(parseSemVer('01.2.3'), null);
  assert.equal(parseSemVer('1.01.2'), null);
  assert.equal(parseSemVer('1.2.03'), null);
  assert.equal(parseSemVer('00.0.0'), null);
});

test('parseSemVer returns null for unsafe core components', () => {
  assert.equal(parseSemVer('9007199254740992.0.0'), null);
  assert.equal(parseSemVer('0.9007199254740992.0'), null);
  assert.equal(parseSemVer('0.0.9007199254740992'), null);
});

test('parseSemVer returns null for leading zeros in all-numeric prerelease identifiers', () => {
  assert.equal(parseSemVer('1.2.3-01'), null);
  assert.equal(parseSemVer('1.2.3-02'), null);
});

test('parseSemVer accepts a non-all-numeric identifier with dashes', () => {
  assert.deepEqual(parseSemVer('1.2.3-1-02'), v(1, 2, 3, ['1-02']));
});

test('parseSemVer accepts numeric zero and single-digit identifiers', () => {
  assert.deepEqual(parseSemVer('1.2.3-0'), v(1, 2, 3, ['0']));
  assert.deepEqual(parseSemVer('1.0.0-0'), v(1, 0, 0, ['0']));
});

test('parseSemVer returns null for empty identifiers', () => {
  assert.equal(parseSemVer('1.2.3-'), null);
  assert.equal(parseSemVer('1.2.3-rc..1'), null);
  assert.equal(parseSemVer('1.2.3-.1'), null);
  assert.equal(parseSemVer('1.2.3-1.'), null);
});

test('parseSemVer returns null for invalid identifier characters', () => {
  assert.equal(parseSemVer('1.2.3-rc!'), null);
  assert.equal(parseSemVer('1.2.3-rc beta'), null);
  assert.equal(parseSemVer('1.2.3-rc+1'), null);
  assert.equal(parseSemVer('1.2.3-rc/1'), null);
});

test('parseSemVer returns null for missing components', () => {
  assert.equal(parseSemVer('1.2'), null);
  assert.equal(parseSemVer('1'), null);
  assert.equal(parseSemVer('.2.3'), null);
  assert.equal(parseSemVer('1..3'), null);
  assert.equal(parseSemVer('1.2.'), null);
});

test('parseSemVer returns null for whitespace', () => {
  assert.equal(parseSemVer(' 1.2.3'), null);
  assert.equal(parseSemVer('1.2.3 '), null);
  assert.equal(parseSemVer('1 .2.3'), null);
  assert.equal(parseSemVer(''), null);
});

test('parseSemVer returns null for non-string input', () => {
  assert.equal(parseSemVer(null as unknown as string), null);
  assert.equal(parseSemVer(undefined as unknown as string), null);
  assert.equal(parseSemVer(123 as unknown as string), null);
  assert.equal(parseSemVer({} as unknown as string), null);
});

test('formatSemVer renders stable and prerelease versions', () => {
  assert.equal(formatSemVer(v(1, 2, 3)), '1.2.3');
  assert.equal(formatSemVer(v(1, 0, 0, ['rc', '1'])), '1.0.0-rc.1');
  assert.equal(formatSemVer(v(0, 0, 0)), '0.0.0');
  assert.equal(formatSemVer(v(1, 2, 3, ['alpha'])), '1.2.3-alpha');
});

test('compareSemVer orders the full chain both ways', () => {
  const chain = [
    v(1, 0, 0, ['alpha']),
    v(1, 0, 0, ['alpha', '1']),
    v(1, 0, 0, ['alpha', 'beta']),
    v(1, 0, 0, ['beta']),
    v(1, 0, 0, ['beta', '2']),
    v(1, 0, 0, ['beta', '11']),
    v(1, 0, 0, ['rc', '1']),
    v(1, 0, 0),
  ];
  for (let i = 0; i < chain.length - 1; i++) {
    assert.ok(compareSemVer(chain[i], chain[i + 1]) < 0, `${formatSemVer(chain[i])} < ${formatSemVer(chain[i + 1])}`);
    assert.ok(compareSemVer(chain[i + 1], chain[i]) > 0, `${formatSemVer(chain[i + 1])} > ${formatSemVer(chain[i])}`);
    assert.equal(compareSemVer(chain[i], chain[i]), 0);
  }
});

test('compareSemVer orders large numeric prerelease identifiers exactly', () => {
  const beyondSafeIntegerA = v(1, 0, 0, ['9007199254740992']);
  const beyondSafeIntegerB = v(1, 0, 0, ['9007199254740993']);
  const veryLongA = v(1, 0, 0, ['9'.repeat(400)]);
  const veryLongB = v(1, 0, 0, ['9'.repeat(400) + '1']);

  for (const [lower, higher] of [
    [beyondSafeIntegerA, beyondSafeIntegerB],
    [veryLongA, veryLongB],
  ]) {
    assert.equal(compareSemVer(lower, higher), -1);
    assert.equal(compareSemVer(higher, lower), 1);
    assert.ok(!Number.isNaN(compareSemVer(lower, higher)));
    assert.ok(!Number.isNaN(compareSemVer(higher, lower)));
  }
});

test('compareSemVer compares core numerically', () => {
  assert.ok(compareSemVer(v(1, 9, 0), v(1, 10, 0)) < 0);
  assert.ok(compareSemVer(v(1, 10, 0), v(1, 9, 0)) > 0);
  assert.equal(compareSemVer(v(1, 10, 0), v(1, 10, 0)), 0);
});

test('compareSemVer rc.2 vs rc.10', () => {
  assert.ok(compareSemVer(v(1, 0, 0, ['rc', '2']), v(1, 0, 0, ['rc', '10'])) < 0);
  assert.ok(compareSemVer(v(1, 0, 0, ['rc', '10']), v(1, 0, 0, ['rc', '2'])) > 0);
});

test('compareSemVer prerelease lower than same core without', () => {
  assert.ok(compareSemVer(v(1, 0, 0, ['rc', '1']), v(1, 0, 0)) < 0);
  assert.ok(compareSemVer(v(1, 0, 0), v(1, 0, 0, ['rc', '1'])) > 0);
});

test('compareSemVer shorter prerelease list lower when equal prefix', () => {
  assert.ok(compareSemVer(v(1, 0, 0, ['alpha', '1']), v(1, 0, 0, ['alpha', '1', 'x'])) < 0);
  assert.ok(compareSemVer(v(1, 0, 0, ['alpha', '1', 'x']), v(1, 0, 0, ['alpha', '1'])) > 0);
});

test('compareSemVer numeric lower than alphanumeric', () => {
  assert.ok(compareSemVer(v(1, 0, 0, ['1']), v(1, 0, 0, ['alpha'])) < 0);
  assert.ok(compareSemVer(v(1, 0, 0, ['alpha']), v(1, 0, 0, ['1'])) > 0);
});

test('compareSemVer alphanumeric identifiers in ASCII order', () => {
  assert.ok(compareSemVer(v(1, 0, 0, ['alpha']), v(1, 0, 0, ['beta'])) < 0);
  assert.ok(compareSemVer(v(1, 0, 0, ['RC']), v(1, 0, 0, ['rc'])) < 0);
});

test('splitTagPattern splits on exactly one {version}', () => {
  assert.deepEqual(splitTagPattern('v{version}'), { prefix: 'v', suffix: '' });
  assert.deepEqual(splitTagPattern('{version}'), { prefix: '', suffix: '' });
  assert.deepEqual(splitTagPattern('release-{version}'), { prefix: 'release-', suffix: '' });
  assert.deepEqual(splitTagPattern('v{version}-lts'), { prefix: 'v', suffix: '-lts' });
  assert.deepEqual(splitTagPattern('r.{version}+'), { prefix: 'r.', suffix: '+' });
  assert.deepEqual(splitTagPattern('{version}extra'), { prefix: '', suffix: 'extra' });
  assert.deepEqual(splitTagPattern('pre{version}post'), { prefix: 'pre', suffix: 'post' });
});

test('splitTagPattern returns null for invalid patterns', () => {
  assert.equal(splitTagPattern('v{version}{version}'), null);
  assert.equal(splitTagPattern('v1.2.3'), null);
  assert.equal(splitTagPattern('{Version}'), null);
  assert.equal(splitTagPattern('{version'), null);
  assert.equal(splitTagPattern('version}'), null);
  assert.equal(splitTagPattern(''), null);
});

test('matchTag extracts version between literal prefix and suffix', () => {
  assert.deepEqual(matchTag('v1.2.3', 'v{version}'), v(1, 2, 3));
  assert.deepEqual(matchTag('v1.2.3-lts', 'v{version}'), v(1, 2, 3, ['lts']));
  assert.equal(matchTag('v1.2.3-extra', 'v{version}-lts'), null);
  assert.deepEqual(matchTag('1.2.3', '{version}'), v(1, 2, 3));
  assert.deepEqual(matchTag('release-1.0.0-rc.1', 'release-{version}'), v(1, 0, 0, ['rc', '1']));
  assert.deepEqual(matchTag('v1.2.3-lts', 'v{version}-lts'), v(1, 2, 3));
  assert.deepEqual(matchTag('r.1.2.3+', 'r.{version}+'), v(1, 2, 3));
});

test('matchTag returns null for wrong prefix, suffix, invalid pattern, invalid version', () => {
  assert.equal(matchTag('latest', 'v{version}'), null);
  assert.equal(matchTag('v1.2', 'v{version}'), null);
  assert.equal(matchTag('x1.2.3', 'v{version}'), null);
  assert.equal(matchTag('v01.2.3', 'v{version}'), null);
  assert.equal(matchTag('v1.2.3+build', 'v{version}'), null);
  assert.equal(matchTag('v1.2.3', 'no-token'), null);
  assert.equal(matchTag('v1.2.3', 'v{version}{version}'), null);
});

test('renderTag substitutes version into pattern', () => {
  assert.equal(renderTag('v{version}', '1.2.3'), 'v1.2.3');
  assert.equal(renderTag('{version}', '1.2.3'), '1.2.3');
  assert.equal(renderTag('release-{version}', '1.0.0'), 'release-1.0.0');
  assert.equal(renderTag('v{version}-lts', '1.2.3'), 'v1.2.3-lts');
  assert.equal(renderTag('r.{version}+', '1.2.3'), 'r.1.2.3+');
});

test('renderTag throws on invalid pattern', () => {
  assert.throws(() => renderTag('v1.2.3', '1.2.3'), Error);
  assert.throws(() => renderTag('no-token', '1.2.3'), Error);
});

test('latestVersion picks highest by compareSemVer ignoring unrelated tags', () => {
  const tags = ['latest', 'v1.2', 'x1.2.3', 'v1.2.3-lts', 'v1.2.3', 'v1.10.0', 'v1.9.0', 'v1.2.3-rc.9'];
  assert.deepEqual(latestVersion(tags, 'v{version}'), v(1, 10, 0));
});

test('latestVersion chooses largest numeric prerelease regardless of tag order', () => {
  const smaller = 'v1.0.0-' + '9'.repeat(400);
  const larger = 'v1.0.0-' + '9'.repeat(400) + '1';
  assert.deepEqual(latestVersion([larger, smaller], 'v{version}'), v(1, 0, 0, ['9'.repeat(400) + '1']));
});

test('latestVersion ignores prerelease when a higher stable exists', () => {
  const tags = ['v1.2.3-rc.9', 'v1.2.3', 'v1.2.3-rc.2'];
  assert.deepEqual(latestVersion(tags, 'v{version}'), v(1, 2, 3));
});

test('latestVersion returns null for empty list and no matches', () => {
  assert.equal(latestVersion([], 'v{version}'), null);
  assert.equal(latestVersion(['latest', 'v1.2', 'x1.2.3'], 'v{version}'), null);
});

test('latestVersion works on shuffled list where highest stable is not last or lexically largest', () => {
  const tags = ['v1.9.0', 'v1.10.0', 'v1.2.3-rc.9', 'v1.2.3', 'v1.0.0'];
  assert.deepEqual(latestVersion(tags, 'v{version}'), v(1, 10, 0));
});
