import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyCiStatuses } from '../src/agent/infra-failure.ts';

// Forgejo's commit status entries carry a description field, checked read-only against the real forge.
test('classifies timeout and runner failures as infrastructure', () => {
  assert.equal(
    classifyCiStatuses([
      { context: 'ci/test', state: 'failure', description: 'Has been cancelled: job timed out after 60m' },
    ]),
    true,
  );
  assert.equal(classifyCiStatuses([{ state: 'error', description: 'No runner available' }]), true);
  assert.equal(classifyCiStatuses([{ state: 'failure', description: 'Test job timed out' }]), true);
  assert.equal(classifyCiStatuses([{ state: 'failure', description: 'Test job timed out on the runner' }]), true);
  assert.equal(
    classifyCiStatuses([
      { state: 'failure', description: 'Job exceeded the timeout after 90 minutes while waiting for checkout' },
    ]),
    true,
  );
  assert.equal(classifyCiStatuses([{ state: 'failure', description: 'Runner lost connection to Forgejo' }]), true);
  assert.equal(classifyCiStatuses([{ state: 'failure', description: 'Runner error: failed to start the job' }]), true);
  assert.equal(
    classifyCiStatuses([{ state: 'failure', description: 'Job timed out while waiting for an available runner' }]),
    true,
  );
  assert.equal(classifyCiStatuses([{ state: 'failure', description: 'runner' }]), false);
  assert.equal(classifyCiStatuses([{ state: 'failure', description: 'No runner available for test job' }]), true);
  assert.equal(classifyCiStatuses([{ status: 'failure', description: 'No runner available' }]), true);
});

test('rejects failures not clearly caused by infrastructure', () => {
  assert.equal(
    classifyCiStatuses([
      {
        state: 'failure',
        description: 'AssertionError: Job exceeded the timeout after 90 minutes while waiting for checkout',
      },
    ]),
    false,
  );
  assert.equal(
    classifyCiStatuses([
      { state: 'failure', description: 'lint: Job exceeded the timeout after 90 minutes while waiting for checkout' },
    ]),
    false,
  );
  assert.equal(classifyCiStatuses([{ state: 'failure', description: '3 tests failed' }]), false);
  assert.equal(
    classifyCiStatuses([
      { state: 'failure', description: 'Test Suites: 1 failed, 1 total; timeout waiting for checkout' },
    ]),
    false,
  );
  assert.equal(classifyCiStatuses([{ state: 'failure', description: 'Tests failed: timeout assertion' }]), false);
  assert.equal(classifyCiStatuses([{ state: 'failure', description: 'lint: runner variable is unused' }]), false);
  assert.equal(
    classifyCiStatuses([{ state: 'failure', description: 'FAIL checkout.spec.ts: timeout assertion' }]),
    false,
  );
  assert.equal(
    classifyCiStatuses([{ state: 'failure', description: 'AssertionError: expected timeout to be 5000' }]),
    false,
  );
  assert.equal(
    classifyCiStatuses([{ state: 'failure', description: 'ESLint found 1 problem: runner is not defined' }]),
    false,
  );
  assert.equal(
    classifyCiStatuses([{ state: 'failure', description: 'AssertionError in checkout.test.ts: timeout assertion' }]),
    false,
  );
  assert.equal(
    classifyCiStatuses([{ state: 'failure', description: 'AssertionError [ERR_ASSERTION]: timeout' }]),
    false,
  );
  assert.equal(classifyCiStatuses([{ state: 'failure', description: 'Assertion failed: timeout' }]), false);
  assert.equal(classifyCiStatuses([{ state: 'failure', description: 'not ok 3 - runner timeout' }]), false);
  assert.equal(
    classifyCiStatuses([
      { state: 'failure', description: 'job timeout' },
      { state: 'failure', description: 'lint: 2 errors' },
    ]),
    false,
  );
});

for (const [reporter, description] of [
  ['Node test spec', '✖ checkout respects timeout (5.2ms)'],
  ['Node test TAP', 'TAP version 13\n# Subtest: checkout respects timeout\nnot ok 1 - checkout respects timeout'],
  ['ESLint stylish', 'src/runner.ts\n  5:3  error  timeout is not defined  no-undef'],
]) {
  test(`rejects ${reporter} diagnostics containing timeout wording`, () => {
    assert.equal(classifyCiStatuses([{ state: 'failure', description }]), false);
  });
}

test('rejects failed test-file summaries containing timeout wording', () => {
  assert.equal(
    classifyCiStatuses([{ state: 'failure', description: 'Test Files  1 failed | 2 passed; timeout assertion' }]),
    false,
  );
});

test('rejects source-located lint diagnostics mentioning a runner', () => {
  assert.equal(
    classifyCiStatuses([
      { state: 'failure', description: 'runner.ts: Unexpected any (@typescript-eslint/no-explicit-any)' },
    ]),
    false,
  );
});

test('ignores successful and pending statuses when at least one failure exists', () => {
  assert.equal(
    classifyCiStatuses([
      { state: 'failure', description: 'job timeout' },
      { state: 'success', description: 'Successful in 1m' },
    ]),
    true,
  );
  assert.equal(classifyCiStatuses([{ state: 'failure' }]), false);
  assert.equal(classifyCiStatuses([]), false);
});

test('matches descriptions case-insensitively', () => {
  assert.equal(classifyCiStatuses([{ state: 'failure', description: 'TIMED OUT' }]), true);
});

test('does not retry test timeouts or lint errors mentioning runners as infrastructure', () => {
  for (const description of [
    'Test timeout of 5000ms exceeded.',
    'expected runner to be x, timeout',
    'Runner error: assertion failed',
    'Runner error: lint failed',
    'not ok 3 - Job timed out while waiting for an available runner',
    "5:3 error 'runner' is not defined no-undef",
  ]) {
    assert.equal(classifyCiStatuses([{ state: 'failure', description }]), false, description);
  }
});

test('classifyCiStatuses accepts a job timeout with explanatory context around the phrase', () => {
  assert.equal(
    classifyCiStatuses([
      {
        state: 'failure',
        description: 'Job exceeded the timeout after 90 minutes while waiting for the runner to start',
      },
    ]),
    true,
  );
  assert.equal(
    classifyCiStatuses([
      {
        state: 'failure',
        description: 'The job running on runner forgejo-2 has exceeded the maximum execution time; timed out',
      },
    ]),
    true,
  );
});

test('classifyCiStatuses does not count a bare runner mention or a test timeout assertion as infrastructure', () => {
  assert.equal(classifyCiStatuses([{ state: 'failure', description: 'runner: 3 tests failed' }]), false);
  assert.equal(classifyCiStatuses([{ state: 'failure', description: 'AssertionError: request timed out' }]), false);
  assert.equal(classifyCiStatuses([{ state: 'failure', description: 'not ok 4 - fetch timeout is honoured' }]), false);
});
