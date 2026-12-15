// @ts-nocheck -- fixtures follow test/attempt-outcomes.test.ts, whose loose typing is deliberate.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { attemptAnalytics, attemptKindMetrics } from '../src/agent/attempt-analytics.ts';
import { JobStore } from '../src/store/jobs.ts';

const DAY = 86400000;
const NOW = 1_700_000_000_000;
const repo = 'owner/hello';
let dir;
let store;
let sequence = 0;

const tokens = () => ({ prompt: 10, completion: 5, cache_read: 0, cache_write: 0, reasoning: 0 });
const attempt = (over = {}) => ({
  schemaVersion: 1,
  jobKey: repo + '#5:ai:ready:' + sequence,
  conversationId: 'c' + sequence,
  repository: repo,
  issue: 5,
  pullRequest: null,
  route: 'ai:ready',
  profile: 'smart',
  tier: 'smart',
  workflowKind: 'issue',
  workflowStage: 'work',
  round: 0,
  retry: 0,
  queuedAt: NOW - 30_000,
  startedAt: NOW - 20_000,
  finishedAt: NOW - 10_000,
  terminalReason: 'finished',
  infrastructureKind: null,
  requestedModel: null,
  actualModel: null,
  actualProvider: null,
  tokens: null,
  costAmount: null,
  costCurrency: null,
  reviewVerdict: null,
  ...over,
});
const merge = (over = {}) => ({
  repository: repo,
  number: 50,
  branch: 'ai/issue-5',
  sha: 'abc',
  merged_at: NOW - 5000,
  two_keys: false,
  ...over,
});
const revert = (over = {}) => ({
  repository: repo,
  number: 50,
  issue: 5,
  sha: 'abc',
  state: 'merged',
  at: NOW - 1000,
  revert: 51,
  ...over,
});
const record = (over = {}) => {
  sequence += 1;
  store.recordAttempt(attempt(over));
};
const trusted = {
  routes: new Set([
    'ai:ready',
    'ai:review',
    'ai:strong',
    'common',
    ...Array.from({ length: 24 }, (_, index) => 'route-' + String(index).padStart(2, '0')),
  ]),
  models: new Set(['req-a', 'act-b', 'model-x']),
};
const analyticsOf = (allowed) => attemptAnalytics(store, NOW, allowed, trusted);
const group = (analytics, dimension, value) => analytics.dimensions[dimension].find((entry) => entry.value === value);

beforeEach(async () => {
  sequence = 0;
  dir = await mkdtemp(join(tmpdir(), 'forgehands-attempt-analytics-'));
  store = new JobStore(join(dir, 'jobs.json'), { error() {} });
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test('terminal attempts are grouped separately by route, requested model, actual model and configured task kind', () => {
  record({
    requestedModel: 'req-a',
    actualModel: null,
    tokens: tokens(),
    costAmount: 1.5,
    costCurrency: 'USD',
    reviewVerdict: 'approved',
  });
  record({
    conversationId: 'c-review',
    route: 'ai:review',
    requestedModel: null,
    actualModel: 'act-b',
    workflowKind: 'pull_request',
    round: 1,
    retry: 1,
    queuedAt: null,
    startedAt: NOW - 8000,
    finishedAt: NOW - 5000,
    terminalReason: 'error',
    costAmount: 2.5,
    costCurrency: 'USD',
  });
  record({
    conversationId: 'c-release',
    requestedModel: 'req-a',
    actualModel: 'act-b',
    workflowKind: 'release',
    round: 2,
    queuedAt: NOW - 4000,
    startedAt: NOW - 3000,
    finishedAt: NOW - 2000,
    tokens: tokens(),
    costAmount: 0,
    costCurrency: 'EUR',
    reviewVerdict: 'no_verdict',
  });

  const analytics = analyticsOf();
  assert.equal(analytics.window_days, 30);
  assert.equal(analytics.samples, 3);

  // Each dimension is its own list; nothing is combined into a Cartesian product.
  assert.deepEqual(
    analytics.dimensions.route.map((entry) => [entry.value, entry.samples]),
    [
      ['ai:ready', 2],
      ['ai:review', 1],
    ],
  );
  assert.deepEqual(
    analytics.dimensions.requested_model.map((entry) => [entry.value, entry.samples]),
    [
      ['req-a', 2],
      ['unknown', 1],
    ],
  );
  assert.deepEqual(
    analytics.dimensions.actual_model.map((entry) => [entry.value, entry.samples]),
    [
      ['act-b', 2],
      ['unknown', 1],
    ],
  );
  // `release` is not one of the fixed route kinds and becomes `other`.
  assert.deepEqual(
    analytics.dimensions.kind.map((entry) => [entry.value, entry.samples]),
    [
      ['issue', 1],
      ['pull_request', 1],
      ['other', 1],
    ],
  );

  const ready = group(analytics, 'route', 'ai:ready');
  assert.equal(ready.samples, 2);
  assert.equal(ready.wall.samples, 2);
  assert.equal(ready.wall.median, 5.5); // [1s, 10s]: the two middle samples are averaged
  assert.equal(ready.wall.p95, 10);
  assert.equal(ready.queue.samples, 2);
  assert.equal(ready.queue.median, 5.5); // [1s, 10s]
  assert.equal(ready.queue.p95, 10);
  assert.deepEqual(ready.success, { count: 2, rate: 1 });
  assert.equal(ready.retries, 0);
  assert.equal(ready.rounds, 1); // the release attempt used round 2
  assert.deepEqual(ready.reviews, {
    observed: 2,
    approved: 1,
    changes_requested: 0,
    blocked: 0,
    no_verdict: 1,
  });
  assert.deepEqual(ready.tokens, { samples: 2, coverage: 1 });
  // The explicit zero cost is a known sample, not a missing one.
  assert.deepEqual(ready.cost, { samples: 2, coverage: 1 });

  // A missing queue timestamp leaves the attempt in the group but out of the queue latency samples.
  const review = group(analytics, 'route', 'ai:review');
  assert.equal(review.samples, 1);
  assert.equal(review.queue.samples, 0);
  assert.equal(review.queue.median, null);
  assert.equal(review.queue.p95, null);
  assert.equal(review.wall.median, 3);
  assert.equal(review.retries, 1);
  assert.equal(review.rounds, 1);
  assert.equal(review.reviews.observed, 0);
});

test('requested model groups publish the tokens spent per model, and a model with no token report has null spend', () => {
  record({
    requestedModel: 'req-a',
    tokens: { prompt: 10, completion: 5, reasoning: 2, cache_read: 0, cache_write: 0 },
  });
  record({
    conversationId: 'c-a2',
    requestedModel: 'req-a',
    tokens: { prompt: 1, completion: 0, cache_read: 9, cache_write: 0, reasoning: 0 },
  });
  record({ conversationId: 'c-x', requestedModel: 'model-x', tokens: null });

  const analytics = analyticsOf();
  assert.deepEqual(group(analytics, 'requested_model', 'req-a').spent, {
    prompt: 11,
    completion: 5,
    reasoning: 2,
    total: 18,
  });
  assert.equal(group(analytics, 'requested_model', 'model-x').spent, null, 'a model with no token report has no sum');
});

test('currencies are reported apart, and spend per completion divides by verified completions only', () => {
  record({ costAmount: 1.5, costCurrency: 'USD', tokens: tokens() });
  record({ conversationId: 'c2', costAmount: 2.5, costCurrency: 'USD', terminalReason: 'error', retry: 1 });
  record({ conversationId: 'c3', costAmount: 0, costCurrency: 'EUR' });
  store.merges.push(merge());

  const analytics = analyticsOf();
  assert.deepEqual(analytics.issue_cohort, {
    merges: 1,
    reverts: 0,
    reopens: 0,
    verified_completions: 1,
  });
  assert.deepEqual(analytics.currencies, [
    { currency: 'USD', spend: 4, samples: 2, coverage: 0.666667, spend_per_verified_completion: 4 },
    { currency: 'EUR', spend: 0, samples: 1, coverage: 0.333333, spend_per_verified_completion: 0 },
  ]);

  // A confirmed revert removes the completion from the denominator but never the attempted spend.
  store.reverts.push(revert());
  const reverted = analyticsOf();
  assert.deepEqual(reverted.issue_cohort, {
    merges: 1,
    reverts: 1,
    reopens: 0,
    verified_completions: 0,
  });
  assert.equal(reverted.currencies[0].currency, 'USD');
  assert.equal(reverted.currencies[0].spend, 4);
  assert.equal(reverted.currencies[0].spend_per_verified_completion, null);

  // A higher-tier escalation on the same issue gets its own route group; duplicate merge and revert
  // records still produce one issue-level outcome, and both attempts keep their spend.
  record({
    conversationId: 'c-escalated',
    route: 'ai:strong',
    tier: 'strong',
    round: 1,
    retry: 1,
    costAmount: 2,
    costCurrency: 'USD',
  });
  store.merges.push(merge());
  store.reverts.push(revert({ at: NOW - 500 }));

  const escalated = analyticsOf();
  assert.deepEqual(
    escalated.dimensions.route.map((entry) => [entry.value, entry.samples]),
    [
      ['ai:ready', 3],
      ['ai:strong', 1],
    ],
  );
  assert.deepEqual(escalated.issue_cohort, {
    merges: 1,
    reverts: 1,
    reopens: 0,
    verified_completions: 0,
  });
  assert.deepEqual(escalated.currencies, [
    { currency: 'USD', spend: 6, samples: 3, coverage: 0.75, spend_per_verified_completion: null },
    { currency: 'EUR', spend: 0, samples: 1, coverage: 0.25, spend_per_verified_completion: null },
  ]);
});

test('an empty ledger has null rates and no groups or currencies, and unfinished attempts are left out', () => {
  const empty = analyticsOf();
  assert.equal(empty.samples, 0);
  assert.deepEqual(empty.dimensions, { route: [], requested_model: [], actual_model: [], kind: [] });
  assert.deepEqual(empty.issue_cohort, { merges: 0, reverts: 0, reopens: 0, verified_completions: 0 });
  assert.deepEqual(empty.currencies, []);

  // No finish yet: not a terminal attempt in the window.
  record({ finishedAt: null, terminalReason: null });
  assert.equal(analyticsOf().samples, 0);

  // A terminal attempt outside the 30-day window is left out too.
  record({ conversationId: 'old', finishedAt: NOW - 31 * DAY, startedAt: NOW - 31 * DAY - 1000 });
  assert.equal(analyticsOf().samples, 0);
});

test('a group without a finished result reports a zero count and a null rate, and missing cost is a null coverage denominator', () => {
  record({ terminalReason: 'error', tokens: null, costAmount: null });
  const group = analyticsOf().dimensions.route[0];
  assert.equal(group.samples, 1);
  assert.deepEqual(group.success, { count: 0, rate: 0 });
  assert.deepEqual(group.tokens, { samples: 0, coverage: 0 });
  assert.deepEqual(group.cost, { samples: 0, coverage: 0 });
  assert.equal(group.wall.median, 10);
});

test('each string dimension is capped to the 20 most common values plus unknown and other, with a lexical tie-break', () => {
  // One common value (2 attempts) and 22 values that all occur once.
  record({ route: 'common', conversationId: 'common-1' });
  record({ route: 'common', conversationId: 'common-2' });
  for (let index = 0; index < 22; index += 1)
    record({
      route: 'route-' + String(index).padStart(2, '0'),
      conversationId: 'route-' + index,
      requestedModel: null,
    });

  const analytics = analyticsOf();
  const routes = analytics.dimensions.route;
  assert.equal(routes.length, 21); // 20 kept values plus other
  assert.equal(group(analytics, 'route', 'common').samples, 2);
  assert.equal(group(analytics, 'route', 'route-18').samples, 1); // the 19th lexical single
  assert.equal(group(analytics, 'route', 'route-19'), undefined);
  assert.equal(group(analytics, 'route', 'route-20'), undefined);
  assert.equal(group(analytics, 'route', 'route-21'), undefined);
  assert.equal(group(analytics, 'route', 'other').samples, 3);
  assert.equal(routes.at(-1).value, 'other');
});

test('a task kind outside the fixed values becomes other and a missing model stays unknown', () => {
  record({ workflowKind: 'release_plan', requestedModel: null, actualModel: null });
  const analytics = analyticsOf();
  assert.deepEqual(
    analytics.dimensions.kind.map((entry) => entry.value),
    ['other'],
  );
  assert.deepEqual(
    analytics.dimensions.requested_model.map((entry) => entry.value),
    ['unknown'],
  );
});

test('publication filters attempts and outcomes to the allowed repositories', () => {
  record({ repository: repo, conversationId: 'hello' });
  record({ repository: 'owner/other', conversationId: 'other' });
  store.merges.push(merge());
  store.merges.push(merge({ repository: 'owner/other', number: 60, branch: 'ai/issue-6' }));

  const filtered = analyticsOf([repo]);
  assert.equal(filtered.samples, 1);
  assert.deepEqual(filtered.issue_cohort.merges, 1);
  assert.deepEqual(
    filtered.dimensions.route.map((entry) => entry.value),
    ['ai:ready'],
  );
  assert.equal(analyticsOf().samples, 2);
});

test('the metric view keeps only the route kind, one sample count and the known ratios and quantiles', () => {
  record({ conversationId: 'a', costAmount: 1, costCurrency: 'USD' });
  record({
    conversationId: 'b',
    workflowKind: 'release',
    terminalReason: 'error',
    queuedAt: null,
    startedAt: NOW - 4000,
    finishedAt: NOW - 2000,
  });
  const metrics = attemptKindMetrics(store, NOW);
  assert.deepEqual(metrics, [
    {
      kind: 'issue',
      samples: 1,
      success_ratio: 1,
      known_cost_ratio: 1,
      wall_median: 10,
      wall_p95: 10,
    },
    {
      kind: 'other',
      samples: 1,
      success_ratio: 0,
      known_cost_ratio: 0,
      wall_median: 2,
      wall_p95: 2,
    },
  ]);
});

test('a replayed merge and revert are counted once, and the revert keeps the attempted spend', () => {
  record({ costAmount: 1.25, costCurrency: 'USD' });
  store.merges.push(merge());
  store.merges.push(merge());
  store.reverts.push(revert());
  store.reverts.push(revert({ at: NOW - 500 }));

  const analytics = analyticsOf();
  assert.deepEqual(analytics.issue_cohort, {
    merges: 1,
    reverts: 1,
    reopens: 0,
    verified_completions: 0,
  });
  assert.equal(analytics.currencies[0].currency, 'USD');
  assert.equal(analytics.currencies[0].spend, 1.25);
  assert.equal(analytics.currencies[0].samples, 1);
  assert.equal(analytics.currencies[0].spend_per_verified_completion, null);
});

test('the published view carries no job, conversation, issue or pull request IDs', () => {
  record({
    conversationId: 'conversation-SECRET-4242',
    jobKey: 'owner/hello#987654321:ai:ready:1',
    issue: 987654321,
    pullRequest: 123456789,
    requestedModel: 'model-x',
    actualModel: 'model-x',
  });

  const text = JSON.stringify(analyticsOf());
  for (const forbidden of [
    'conversation-SECRET-4242',
    '987654321',
    '123456789',
    'owner/hello',
    'jobKey',
    'conversationId',
  ])
    assert.ok(!text.includes(forbidden), 'the published view must not contain ' + forbidden);
  assert.ok(text.includes('model-x'), 'the bounded model dimension stays a value');
});

test('free-form ledger strings are not published as route, model or currency values', () => {
  const freeForm = {
    route: 'synthetic route note',
    requestedModel: 'synthetic private note',
    actualModel: 'synthetic actual model note',
    costAmount: 3,
    costCurrency: 'synthetic currency note',
  };
  record(freeForm);
  const credentials = {
    route: 'sk-synthetic-route-token',
    requestedModel: 'https://demo:synthetic@example.invalid/model',
    actualModel: 'sk-synthetic-model-token',
  };
  record(credentials);

  const analytics = analyticsOf();
  const text = JSON.stringify(analytics);
  for (const forbidden of [...Object.values(freeForm), ...Object.values(credentials)].filter(
    (value) => typeof value === 'string',
  ))
    assert.ok(!text.includes(forbidden), 'the published view must not contain ' + forbidden);

  assert.deepEqual(
    analytics.dimensions.route.map((entry) => entry.value),
    ['unknown'],
  );
  assert.deepEqual(
    analytics.dimensions.requested_model.map((entry) => entry.value),
    ['unknown'],
  );
  assert.deepEqual(
    analytics.dimensions.actual_model.map((entry) => entry.value),
    ['unknown'],
  );
  assert.deepEqual(analytics.currencies, []);
});

test('no route or model becomes public without a trusted allowlist', () => {
  record({ requestedModel: 'req-a', actualModel: 'act-b' });
  const result = attemptAnalytics(store, NOW);
  for (const dimension of ['route', 'requested_model', 'actual_model'])
    assert.deepEqual(
      result.dimensions[dimension].map((row) => row.value),
      ['unknown'],
    );
});
