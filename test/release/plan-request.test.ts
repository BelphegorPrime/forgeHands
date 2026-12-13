import assert from 'node:assert/strict';
import test from 'node:test';
import { checkReleasePlanVersion, parseReleasePlanRequest } from '../../src/release/plan-request.ts';

const body =
  'Version: 1.4.0\nTheme: faster reviews\nMax features: 4\nOff limits: API\nBreaking: no\nTarget date: 2028-02-29';

test('release plan fields are explicit; quoted, code and commented examples confer no authority', () => {
  const actual = parseReleasePlanRequest(
    ['> Version: 8.0.0', '~~~', 'Max features: 999', '~~~', '<!--', 'Breaking: yes', '-->', body].join('\n'),
  );
  assert.deepEqual(actual, {
    status: 'parsed',
    request: {
      version: '1.4.0',
      theme: 'faster reviews',
      maxFeatures: 4,
      offLimits: 'API',
      breakingAllowed: false,
      targetDate: '2028-02-29',
    },
  });
});

test('reject ambiguous choices, non-stable versions, invalid bounds and invalid dates', () => {
  for (const malformed of [
    body + '\nBreaking: yes',
    body.replace('1.4.0', '1.4.0-rc.2'),
    body.replace('features: 4', 'features: 21'),
    body.replace('2028-02-29', '2027-02-29'),
    body.replace('Off limits: API', 'Off limits: '),
    body + '\n~~~\n',
  ])
    assert.equal(parseReleasePlanRequest(malformed).status, 'blocked');
});

test('new breaking changes on a minor plan are blocked; they never silently change its target', () => {
  assert.deepEqual(checkReleasePlanVersion('1.3.2', '1.4.0', false), { status: 'matched' });
  assert.deepEqual(checkReleasePlanVersion('1.3.2', '1.4.0', true), {
    status: 'blocked',
    reason: 'release_plan_breaking_requires_major',
  });
  assert.deepEqual(checkReleasePlanVersion('1.3.2', '2.0.0', true), { status: 'matched' });
  assert.equal(checkReleasePlanVersion('1.3.2', '1.3.2', false).status, 'blocked');
});
