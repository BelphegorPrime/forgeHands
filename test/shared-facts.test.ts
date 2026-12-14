import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentBranch, issueOfBranch } from '../src/utils/bot-rules.ts';
import { duration } from '../src/server/status/render.ts';
import { addTokens, roundCost, sumTokens, TOKEN_FIELDS } from '../src/utils/usage.ts';
import { ageText } from '../ui/src/factory-view.ts';

test('token helpers agree: the three tier fields of a sum equal the same fields of the five-field sum', () => {
  const runs = [
    { prompt: 10, completion: 5, cache_read: 3, cache_write: 2, reasoning: 1 },
    { prompt: 7, completion: Number.NaN, cache_read: undefined },
  ];
  const all = sumTokens(runs);
  assert.deepEqual(all, { prompt: 17, completion: 5, cache_read: 3, cache_write: 2, reasoning: 1 });
  const tier = { prompt: 0, completion: 0, cache_read: 0 };
  for (const run of runs) addTokens(tier, run, ['prompt', 'completion', 'cache_read'] as const);
  assert.deepEqual(tier, { prompt: all.prompt, completion: all.completion, cache_read: all.cache_read });
  assert.deepEqual(Object.keys(all), [...TOKEN_FIELDS]);
});

test('cost is rounded to three decimals', () => {
  assert.equal(roundCost(0.1 + 0.2), 0.3);
  assert.equal(roundCost(1.23456), 1.235);
  assert.equal(roundCost(0), 0);
});

test('agent branch name: built from the ticket and read back, other names have no ticket', () => {
  assert.equal(agentBranch(42), 'ai/issue-42');
  assert.equal(issueOfBranch(agentBranch(42)), 42);
  for (const name of [
    'ai/revert-42',
    'ai/issue-',
    'ai/issue-4x',
    'xai/issue-4',
    'ai/issue-4/extra',
    'main',
    '',
    null,
    undefined,
  ]) {
    assert.equal(issueOfBranch(name), null, String(name));
  }
});

test('the status page and the UI write a duration the same way at every threshold', () => {
  const generated = '2026-06-30T12:00:00.000Z';
  for (const seconds of [0, 29, 30, 600, 5399, 5400, 9000, 171999, 172000, 172800, 259200, 1000000]) {
    const since = new Date(Date.parse(generated) - seconds * 1000).toISOString();
    assert.equal(ageText(since, generated), 'for ' + duration(seconds), String(seconds));
  }
});
