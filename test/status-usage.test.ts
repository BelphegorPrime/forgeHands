import { test } from 'node:test';
import assert from 'node:assert/strict';
import { issueUsage, expensiveIssues } from '../src/server/status.ts';

const t = (prompt: number, completion: number) => ({ prompt, completion, cache_read: 5, cache_write: 0, reasoning: 1 });

test('issueUsage sums reported runs per kind and keeps missing values null', () => {
  const usage = issueUsage([
    { kind: 'issue', tokens: t(100, 10), cost: null },
    { kind: 'ci_success', tokens: null, cost: null },
    { kind: 'issue', tokens: t(50, 5), cost: 0.5 },
  ]);
  assert.deepEqual(usage.tokens, { prompt: 150, completion: 15, cache_read: 10, cache_write: 0, reasoning: 2 });
  assert.equal(usage.cost, 0.5);
  assert.equal(usage.runs, 3);
  assert.equal(usage.reported, 2);
  assert.equal(usage.by_kind.ci_success.tokens, null);
  assert.equal(usage.by_kind.ci_success.cost, null);
  assert.equal(usage.by_kind.issue.reported, 2);
});

test('issueUsage without any report is null, not 0', () => {
  const usage = issueUsage([{ kind: 'issue', tokens: null, cost: null }]);
  assert.equal(usage.tokens, null);
  assert.equal(usage.cost, null);
});

test('expensiveIssues lists open tickets with tokens, most first, at most the limit', () => {
  const mk = (issue: string, tokens: ReturnType<typeof t> | null, closed?: true) => ({
    issue,
    issue_url: null,
    title: issue,
    rounds: 1,
    ...(closed ? { closed } : {}),
    usage: issueUsage([{ kind: 'issue', tokens, cost: null }]),
  });
  const list = expensiveIssues(
    [mk('r#1', t(10, 1)), mk('r#2', t(500, 1)), mk('r#3', t(900, 1), true), mk('r#4', null), mk('r#5', t(20, 1))],
    2,
  );
  assert.deepEqual(
    list.map((row) => row.issue),
    ['r#2', 'r#5'],
  );
  assert.equal(list[0].tokens, 502);
});
