import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeScenarioHeader, parseScenario } from '../../src/e2e/format.ts';
import { decodeReleaseRequestText, parseReleaseRequest } from '../../src/release/request.ts';
import { decodeSemVer, decodeTagPattern, parseSemVer, splitTagPattern } from '../../src/release/semver.ts';

test('release grammar decoders provide stable field paths without changing legacy return values', () => {
  assert.deepEqual(decodeSemVer('1.2.3-rc.2'), {
    ok: true,
    value: parseSemVer('1.2.3-rc.2'),
  });
  assert.deepEqual(decodeSemVer('1.2.3-rc.02'), {
    ok: false,
    issues: [{ code: 'invalid_format', path: ['prerelease', 1] }],
  });
  assert.equal(parseSemVer('1.2.3-rc.02'), null);
  assert.deepEqual(decodeTagPattern('v{version}-dist'), {
    ok: true,
    value: splitTagPattern('v{version}-dist'),
  });
  assert.deepEqual(decodeTagPattern('{version}{version}'), {
    ok: false,
    issues: [{ code: 'invalid_format', path: [] }],
  });
  assert.equal(splitTagPattern('{version}{version}'), null);
  assert.deepEqual(decodeReleaseRequestText({ title: 'Release minor', body: 15 }), {
    ok: false,
    issues: [{ code: 'invalid_type', path: ['body'] }],
  });
  assert.deepEqual(parseReleaseRequest('Release minor', 15 as unknown as string), {
    ok: false,
    error: 'body must be a string; provide the ticket body as text',
  });
});

test('scenario header decoder preserves the established coercion and contextual parser errors', () => {
  const data = { name: 7, title: 'A scenario', description: '', steps: [{ do: 'settle', seconds: '2' }] };
  assert.deepEqual(decodeScenarioHeader(data), {
    ok: true,
    value: { ...data, name: '7', experimental: false, precondition: null },
  });
  assert.deepEqual(parseScenario(data), {
    ...data,
    name: '7',
    experimental: false,
    precondition: null,
    steps: [{ do: 'settle', seconds: 2 }],
  });
  assert.deepEqual(decodeScenarioHeader({ ...data, experimental: true }), {
    ok: false,
    issues: [{ code: 'invalid_format', path: ['precondition'] }],
  });
  assert.throws(() => parseScenario({ ...data, experimental: true }), {
    message: 'scenario 7: an experimental scenario needs a precondition',
  });
  assert.throws(() => parseScenario({ ...data, steps: [{ do: 'assert', that: { issue: '$missing' } }] }), {
    message: 'scenario 7, step 1: issue refers to $missing, which no earlier step sets',
  });
});
