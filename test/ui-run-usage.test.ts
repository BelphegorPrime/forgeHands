import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  formatTokenCount,
  modelTokenRows,
  roleLabel,
  spentOf,
  sumSpent,
  tokenRanking,
  tokenRows,
} from '../ui/src/run-usage.ts';

test('formatTokenCount shows a dash for a count nobody reported and keeps an explicit zero', () => {
  assert.equal(formatTokenCount(undefined), '—');
  assert.equal(formatTokenCount(null), '—');
  assert.equal(formatTokenCount(Number.NaN), '—');
  assert.equal(formatTokenCount(0), '0');
  assert.equal(formatTokenCount(1234567), '1,234,567');
});

test('the usage view never formats a token count or a run as money', () => {
  for (const value of [0, 0.0012, 12.5, 1234567]) assert.doesNotMatch(formatTokenCount(value), /[$€£]|USD/);
  const view = readFileSync(new URL('../ui/src/App.tsx', import.meta.url), 'utf8');
  const runUsage = readFileSync(new URL('../ui/src/run-usage.ts', import.meta.url), 'utf8');
  for (const source of [view, runUsage]) {
    assert.doesNotMatch(source, /style: 'currency'|currency: 'USD'|formatRunCost|money\(/);
    assert.doesNotMatch(source, /<dt>Cost<\/dt>|>Cost</);
  }
});

test('tokenRows lists every counter in order, then the total of prompt, completion and reasoning', () => {
  assert.deepEqual(tokenRows({ prompt: 10, cache_read: 0 }), [
    { label: 'Prompt', value: '10' },
    { label: 'Completion', value: '—' },
    { label: 'Cache read', value: '0' },
    { label: 'Cache write', value: '—' },
    { label: 'Reasoning', value: '—' },
    { label: 'Total', value: '10' },
  ]);
  assert.deepEqual(tokenRows({ prompt: 10, completion: 5, reasoning: 2 }).at(-1), { label: 'Total', value: '17' });
  assert.equal(
    tokenRows(undefined).every((row) => row.value === '—'),
    true,
  );
});

test('spentOf sums only the reported prompt, completion and reasoning counters, null when none is reported', () => {
  assert.deepEqual(spentOf({ prompt: 10, cache_read: 99 }), {
    prompt: 10,
    completion: null,
    reasoning: null,
    total: 10,
  });
  assert.deepEqual(spentOf({ reasoning: 0 }), { prompt: null, completion: null, reasoning: 0, total: 0 });
  assert.equal(spentOf({ cache_read: 4 }), null);
  assert.equal(spentOf(undefined), null);
});

test('sumSpent adds the reported counters of several rows and skips rows without a report', () => {
  assert.deepEqual(
    sumSpent([
      { prompt: 10, completion: null, reasoning: 1, total: 11 },
      null,
      { prompt: 5, completion: 2, reasoning: null, total: 7 },
    ]),
    { prompt: 15, completion: 2, reasoning: 1, total: 18 },
  );
  assert.equal(sumSpent([null, undefined]), null);
});

test('roleLabel names the four configured roles for people', () => {
  assert.equal(roleLabel('planner'), 'Planner');
  assert.equal(roleLabel('worker'), 'Worker');
  assert.equal(roleLabel('reviewer'), 'Reviewer');
  assert.equal(roleLabel('security_review'), 'Security review');
});

test('tokenRanking keeps the ranked rows with their tokens in order and tolerates an older response without the field', () => {
  const row = { issue: 'owner/repo#7', issue_url: null, title: 'Seven', tokens: 2500, cost: 2.5 };
  assert.deepEqual(tokenRanking([row]), [row]);
  assert.deepEqual(tokenRanking(undefined), []);
  assert.deepEqual(tokenRanking(null), []);
  assert.deepEqual(tokenRanking({ not: 'a list' }), []);
  assert.deepEqual(tokenRanking([row, { issue: 'broken', tokens: 'many' }]), [row]);
});

test('modelTokenRows lists each model with its attempts and spent tokens, a dash without a report, and drops a malformed group', () => {
  const rows = modelTokenRows([
    { value: 'model-a', samples: 3, spent: { prompt: 1200, completion: 300, reasoning: null, total: 1500 } },
    { value: 'model-b', samples: 1, spent: null },
    { value: 42, samples: 1, spent: null },
    { value: 'model-c' },
  ]);
  assert.deepEqual(rows, [
    { model: 'model-a', attempts: '3', prompt: '1,200', completion: '300', reasoning: '—', total: '1,500' },
    { model: 'model-b', attempts: '1', prompt: '—', completion: '—', reasoning: '—', total: '—' },
  ]);
  assert.deepEqual(modelTokenRows(undefined), []);
});
