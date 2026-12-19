// Tests for the offline shadow evaluation runner: the corpus bound, the pre-flight baseline, zero denominators and redacted output.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  baselineVerdicts,
  CASE_LIMIT,
  loadCases,
  type ShadowCase,
  summarize,
  type Verdict,
} from '../tools/shadow-eval/run.ts';

const runner = fileURLToPath(new URL('../tools/shadow-eval/run.ts', import.meta.url));
const corpusRaw = readFileSync(new URL('../tools/shadow-eval/cases.json', import.meta.url), 'utf8');

const sample = (id: string, expected: ShadowCase['expected']): ShadowCase => ({
  id,
  title: 'A title',
  body: 'A body',
  expected,
  rationale: 'A rationale',
});

test('the runner loads the frozen corpus of 18 cases within the bound', () => {
  const cases = loadCases(corpusRaw);
  assert.equal(cases.length, 18);
  assert.ok(cases.length <= CASE_LIMIT);
});

test('the runner refuses a corpus above the 18-case bound', () => {
  const raw = JSON.stringify(Array.from({ length: CASE_LIMIT + 1 }, (_, i) => sample(`c${i}`, 'direct')));
  assert.throws(() => loadCases(raw), /bound is 18/);
});

test('the runner refuses a case with an extra key, so no unexpected field can reach a provider', () => {
  const raw = JSON.stringify([{ ...sample('c1', 'direct'), extra: 'x' }]);
  assert.throws(() => loadCases(raw), /unexpected keys/);
});

test('the runner refuses an unknown expected verdict', () => {
  const raw = JSON.stringify([{ ...sample('c1', 'direct'), expected: 'maybe' }]);
  assert.throws(() => loadCases(raw), /unexpected verdict/);
});

test('the pre-flight baseline blocks every corpus case, because the prose bodies lack Steps, Files and Acceptance', async () => {
  // A known disagreement: the rules are a worker-ticket format check, so the baseline cannot tell direct from epic on this corpus.
  const verdicts = await baselineVerdicts(loadCases(corpusRaw));
  assert.equal(verdicts.length, 18);
  for (const verdict of verdicts) assert.ok(verdict.blockingRules.includes(5), `${verdict.id} lacks a Files heading`);
});

test('the summary counts false splits on direct cases and missed epics on epic cases', () => {
  const verdicts: Verdict[] = [
    { id: 'd1', expected: 'direct', blockingRules: [2] },
    { id: 'd2', expected: 'direct', blockingRules: [] },
    { id: 'e1', expected: 'epic', blockingRules: [] },
    { id: 'e2', expected: 'epic', blockingRules: [5] },
    { id: 'a1', expected: 'ambiguous', blockingRules: [2] },
  ];
  const summary = summarize(verdicts);
  assert.deepEqual(summary.direct.falseSplits, { count: 1, denominator: 2, rate: 0.5 });
  assert.deepEqual(summary.epic.missed, { count: 1, denominator: 2, rate: 0.5 });
  assert.deepEqual(summary.ambiguous.blocked, { count: 1, denominator: 1, rate: 1 });
});

test('the summary reports a rate of null, not zero, when a denominator is zero', () => {
  const summary = summarize([{ id: 'd1', expected: 'direct', blockingRules: [] }]);
  assert.equal(summary.epic.missed.denominator, 0);
  assert.equal(summary.epic.missed.rate, null);
  assert.equal(summary.ambiguous.blocked.rate, null);
});

test('the summary makes no provider call and reports no abstention or outage', () => {
  const summary = summarize([{ id: 'd1', expected: 'direct', blockingRules: [] }]);
  assert.equal(summary.providerCalls, 0);
  assert.equal(summary.attempts, 1);
});

test('the live mode refuses to run and names the missing intake and the approval', () => {
  const result = spawnSync(process.execPath, [runner, '--live'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /live run unavailable/);
  assert.match(result.stderr, /#1306/);
});

test('the default run prints ids and counts only, never ticket text or rationales', () => {
  const result = spawnSync(process.execPath, [runner], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const cases = loadCases(corpusRaw);
  for (const entry of cases) {
    assert.ok(!result.stdout.includes(entry.rationale), `${entry.id}: rationale leaked`);
    assert.ok(!result.stdout.includes(entry.title), `${entry.id}: title leaked`);
  }
  assert.ok(!result.stdout.includes('"expected"'), 'expected labels must not be printed');
});
