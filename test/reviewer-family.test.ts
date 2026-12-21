// Reviewer model family evidence (decision 2026-12-21, #1614): off by default, only an attempt-bound field counts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attemptFamily, reviewerFamilyDecision } from '#src/agent/reviewer-family.js';
import { loadConfig } from '#src/config.js';
import { env, withMerge } from './helpers/direct.ts';

const known = (family: string) => ({ origin: 'attempt' as const, family });
const unknown = { origin: 'unknown' as const };

test('reviewer family policy: off by default and nothing is decided', () => {
  assert.equal(loadConfig(env(withMerge())).reviewerFamilyPolicy, 'off');
  assert.deepEqual(reviewerFamilyDecision('off', unknown, unknown), { action: 'none' });
  assert.deepEqual(reviewerFamilyDecision('off', known('a'), known('a')), { action: 'none' });
});

test('reviewer family policy: preferred reports an unknown family and does not hold', () => {
  assert.equal(loadConfig(env(withMerge({ REVIEWER_FAMILY_POLICY: 'preferred' }))).reviewerFamilyPolicy, 'preferred');
  assert.deepEqual(reviewerFamilyDecision('preferred', unknown, known('a')), { action: 'report', reason: 'unknown' });
  assert.deepEqual(reviewerFamilyDecision('preferred', known('a'), unknown), { action: 'report', reason: 'unknown' });
});

test('reviewer family policy: required holds the run on an unknown family', () => {
  assert.equal(loadConfig(env(withMerge({ REVIEWER_FAMILY_POLICY: 'required' }))).reviewerFamilyPolicy, 'required');
  assert.deepEqual(reviewerFamilyDecision('required', unknown, known('a')), { action: 'hold', reason: 'unknown' });
  assert.deepEqual(reviewerFamilyDecision('required', known('a'), unknown), { action: 'hold', reason: 'unknown' });
});

test('reviewer family policy: a known family from the attempt field passes when it differs', () => {
  assert.deepEqual(reviewerFamilyDecision('required', known('a'), known('b')), { action: 'pass' });
  assert.deepEqual(reviewerFamilyDecision('preferred', known('a'), known('b')), { action: 'pass' });
});

test('reviewer family policy: the same family holds in required mode and is only reported in preferred mode', () => {
  assert.deepEqual(reviewerFamilyDecision('required', known('a'), known('a')), {
    action: 'hold',
    reason: 'same_family',
  });
  assert.deepEqual(reviewerFamilyDecision('preferred', known('a'), known('a')), {
    action: 'report',
    reason: 'same_family',
  });
});

test('reviewer family policy: an alias or a provider in the conversation read is never accepted as the family', () => {
  const conversation = {
    agent: { llm: { model: 'example/requested-alias', custom_llm_provider: 'example-provider' } },
    execution_status: 'finished',
  };
  assert.deepEqual(attemptFamily(conversation), unknown);
  assert.deepEqual(reviewerFamilyDecision('required', attemptFamily(conversation), known('b')), {
    action: 'hold',
    reason: 'unknown',
  });
});

test('reviewer family policy: a value other than off, preferred or required stops the start', () => {
  assert.throws(
    () => loadConfig(env(withMerge({ REVIEWER_FAMILY_POLICY: 'strict' }))),
    /REVIEWER_FAMILY_POLICY must be off, preferred or required/,
  );
});
