import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expensiveRanking, formatRunCost, formatTokenCount, roleLabel, tokenRows } from '../ui/src/run-usage.ts';

test('formatTokenCount shows a dash for a count nobody reported and keeps an explicit zero', () => {
  assert.equal(formatTokenCount(undefined), '—');
  assert.equal(formatTokenCount(null), '—');
  assert.equal(formatTokenCount(Number.NaN), '—');
  assert.equal(formatTokenCount(0), '0');
  assert.equal(formatTokenCount(1234567), '1,234,567');
});

test('formatRunCost shows a dash for an unknown cost, zero as zero and a small positive cost without rounding it to zero', () => {
  assert.equal(formatRunCost(undefined), '—');
  assert.equal(formatRunCost(null), '—');
  assert.equal(formatRunCost(0), '$0.00');
  assert.equal(formatRunCost(0.0012), '$0.0012');
  assert.notEqual(formatRunCost(0.000004), '$0.00');
  assert.equal(formatRunCost(12.5), '$12.50');
});

test('tokenRows lists every counter in order, the reasoning one included, with a dash for each unreported counter', () => {
  assert.deepEqual(tokenRows({ prompt: 10, cache_read: 0 }), [
    { label: 'Prompt', value: '10' },
    { label: 'Completion', value: '—' },
    { label: 'Cache read', value: '0' },
    { label: 'Cache write', value: '—' },
    { label: 'Reasoning', value: '—' },
  ]);
  assert.equal(
    tokenRows(undefined).every((row) => row.value === '—'),
    true,
  );
});

test('roleLabel names the four configured roles for people', () => {
  assert.equal(roleLabel('planner'), 'Planner');
  assert.equal(roleLabel('worker'), 'Worker');
  assert.equal(roleLabel('reviewer'), 'Reviewer');
  assert.equal(roleLabel('security_review'), 'Security review');
});

test('expensiveRanking keeps the ranked rows in order and tolerates an older response without the field', () => {
  const row = { issue: 'owner/repo#7', issue_url: null, title: 'Seven', cost: 2.5 };
  assert.deepEqual(expensiveRanking([row]), [row]);
  assert.deepEqual(expensiveRanking(undefined), []);
  assert.deepEqual(expensiveRanking(null), []);
  assert.deepEqual(expensiveRanking({ not: 'a list' }), []);
  assert.deepEqual(expensiveRanking([row, { issue: 'broken' }]), [row]);
});
