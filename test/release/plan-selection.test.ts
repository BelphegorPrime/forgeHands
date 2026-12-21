import assert from 'node:assert/strict';
import test from 'node:test';
import { parseReleasePlanRequest } from '#src/release/plan-request.js';
import { bindReleasePlanProposal, selectReleasePlanFeatures } from '#src/release/plan-selection.js';

const feature = { title: 'Review telemetry', reason: 'Supports the release theme', size: 'M', breaking: false };
function fixture(version = '1.4.0', breaking = 'no', proposeNextMajor = false) {
  const result = parseReleasePlanRequest(
    'Version: ' + version + '\nTheme: reviews\nMax features: 4\nOff limits: API\nBreaking: ' + breaking,
  );
  if (result.status !== 'parsed') assert.fail();
  const identity = { repository: 'marcel/forgehands', issue: 17 };
  const input = {
    ...identity,
    request: result.request,
    baseline: '1.3.2',
    features: [
      feature,
      { ...feature, title: 'Simpler review API', breaking: true },
      { ...feature, title: 'Review history' },
    ],
  };
  const bound = bindReleasePlanProposal(input);
  if (bound.status !== 'proposed') assert.fail();
  const approve = (items: string, proposal = bound.digest) =>
    selectReleasePlanFeatures(
      bound,
      { ...identity, body: '/forgehands plan select ' + proposal + ' ' + items },
      proposeNextMajor,
    );
  return { identity, input, bound, approve };
}

test('select only the explicitly named features of the exact proposal, in canonical order', () => {
  const f = fixture();
  const selected = f.approve('f3,f1');
  if (selected.status !== 'selected') assert.fail(selected.reason);
  assert.deepEqual(
    selected.selected.map((x) => x.id),
    ['f1', 'f3'],
  );
  for (const invalid of ['f100', 'f3,f3', 'f1\n', 'f5', 'f1, f3']) assert.equal(f.approve(invalid).status, 'blocked');
  assert.equal(f.approve('f1', 'a'.repeat(64)).status, 'blocked');
  assert.equal(
    selectReleasePlanFeatures(
      f.bound,
      {
        ...f.identity,
        issue: 18,
        body: '/forgehands plan select ' + f.bound.digest + ' f1',
      },
      false,
    ).status,
    'blocked',
  );
});

test('reject a duplicate proposal title, excessive features and edits behind a stored digest', () => {
  const f = fixture();
  assert.equal(
    bindReleasePlanProposal({ ...f.input, features: [feature, { ...feature, title: 'REVIEW TELEMETRY' }] }).status,
    'blocked',
  );
  assert.equal(bindReleasePlanProposal({ ...f.input, features: Array(5).fill(feature) }).status, 'blocked');
  f.bound.proposal.features[0].reason = 'edited';
  assert.equal(f.approve('f1').status, 'blocked');
});

test('a breaking selection needs explicit permission before any version is considered', () => {
  assert.deepEqual(fixture().approve('f2'), {
    status: 'blocked',
    reason: 'release_plan_selection_breaking_not_allowed',
  });
});

test('with RELEASE_BREAKING_MAJOR_PROPOSAL off a breaking feature on a minor plan does not propose a next major', () => {
  assert.deepEqual(fixture('1.4.0', 'yes').approve('f2'), {
    status: 'blocked',
    reason: 'release_plan_breaking_requires_major',
  });
  const major = fixture('2.0.0', 'yes').approve('f2');
  const minor = fixture('1.4.0', 'yes').approve('f1');
  if (major.status !== 'selected' || minor.status !== 'selected') assert.fail();
  assert.equal(major.version, '2.0.0');
  assert.equal(major.majorProposed, false);
  assert.equal(minor.version, '1.4.0');
  assert.equal(minor.majorProposed, false);
});

test('with RELEASE_BREAKING_MAJOR_PROPOSAL on a breaking feature on a minor plan proposes the next major', () => {
  assert.deepEqual(fixture('1.4.0', 'yes', true).approve('f2'), {
    status: 'selected',
    selected: [
      { id: 'f2', title: 'Simpler review API', reason: 'Supports the release theme', size: 'M', breaking: true },
    ],
    version: '2.0.0',
    majorProposed: true,
  });
  const minor = fixture('1.4.0', 'yes', true).approve('f1');
  if (minor.status !== 'selected') assert.fail();
  assert.equal(minor.version, '1.4.0');
  assert.equal(minor.majorProposed, false);
});
