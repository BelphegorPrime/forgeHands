import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from '../src/store/jobs.ts';
import { metrics } from '../src/metrics.ts';
import { INFRA_KINDS, INFRA_RETRY_DELAYS_MS, INFRA_RETRY_LIMIT, classifyProviderError, countInfraFailure, infraBackoff } from '../src/agent/infra-failure.ts';
import { UNAVAILABLE_CODES } from '../src/agent/run-states.ts';

const MINUTE = 60_000;
const quiet = { error() {} };
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-infra-failure-'));
  metrics.reset();
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test('the backoff is 10, 30 and 80 minutes, then null', () => {
  assert.deepEqual([0, 1, 2].map(infraBackoff), [10 * MINUTE, 30 * MINUTE, 80 * MINUTE]);
  assert.equal(infraBackoff(INFRA_RETRY_LIMIT), null);
  assert.equal(infraBackoff(7), null);
  assert.equal(INFRA_RETRY_LIMIT, 3);
  assert.equal(INFRA_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0), 120 * MINUTE);
});

test('a negative or fractional retry count has no delay', () => {
  assert.equal(infraBackoff(-1), null);
  assert.equal(infraBackoff(0.5), null);
  assert.equal(infraBackoff(Number.NaN), null);
});

test('the kinds are provider, clone and ci', () => {
  assert.deepEqual([...INFRA_KINDS], ['provider', 'clone', 'ci']);
});

test('provider outages are infrastructure, rate limit, iteration limit and unknown codes are not', () => {
  for (const code of [...UNAVAILABLE_CODES, 'LLMServiceUnavailableError', 'LLMConnectionError', 'APIConnectionError', 'InternalServerError', 'ServiceUnavailableError']) {
    assert.equal(classifyProviderError(code), true, code);
  }
  for (const code of ['MaxIterationsReached', 'LLMRateLimitError', 'SomethingElse', '', undefined]) {
    assert.equal(classifyProviderError(code), false, String(code));
  }
});

test('countInfraFailure counts by kind and folds an unknown kind into other', () => {
  countInfraFailure('provider');
  countInfraFailure('provider');
  countInfraFailure('ci');
  countInfraFailure('raw clone output: secret');
  const series = metrics.read('forgehands_infra_failures_total');
  const value = (kind: string) => series.find((entry) => entry.labels.kind === kind)?.value;
  assert.equal(value('provider'), 2);
  assert.equal(value('ci'), 1);
  assert.equal(value('other'), 1);
  assert.equal(series.length, 3);
  assert.match(metrics.render(), /# TYPE forgehands_infra_failures_total counter/);
});

test('a real store round trip keeps the infrastructure fields of a job', async () => {
  const file = join(dir, 'jobs.json');
  const first = new JobStore(file, quiet);
  const job = first.add({ key: 'owner/a#1:ai:ready', label: 'ai:ready', status: 'queued', created: 1_700_000_000_000, infra_retry: 2, infra_kind: 'provider', infra_failures: { provider: 2, ci: 1 },
    event: { type: 'issues.labeled', label: 'ai:ready', repository: { full_name: 'owner/a' }, issue: { number: 1 } } } as any);
  await first.persist();
  const second = new JobStore(file, quiet);
  await second.load();
  const stored = second.jobs.get(job.id)!;
  assert.equal(stored.infra_retry, 2);
  assert.equal(stored.infra_kind, 'provider');
  assert.deepEqual(stored.infra_failures, { provider: 2, ci: 1 });
});

test('a provider failure is retried every two hours for seven days, clone and CI failures only three times', async () => {
  const { retryInfra, PROVIDER_RETRY_INTERVAL_MS, PROVIDER_RETRY_WINDOW_MS } = await import('../src/agent/infra-failure.ts');
  const start = 1_700_000_000_000;
  const provider: any = { status: 'running', infra_retry: INFRA_RETRY_LIMIT, fell_back: 'ai:ready-free', infra_since: start };
  assert.equal(await retryInfra(null, provider, 'provider', start + 3600_000), true);
  assert.equal(provider.next_try, start + 3600_000 + PROVIDER_RETRY_INTERVAL_MS);
  assert.equal(provider.status, 'queued');
  assert.equal(provider.fell_back, undefined, 'the next try starts on the own route and can fall back again');
  const late: any = { status: 'running', infra_retry: 20, infra_since: start };
  assert.equal(await retryInfra(null, late, 'provider', start + PROVIDER_RETRY_WINDOW_MS), false);
  for (const kind of ['clone', 'ci'] as const) {
    const job: any = { status: 'running', infra_retry: INFRA_RETRY_LIMIT, infra_since: start };
    assert.equal(await retryInfra(null, job, kind, start + MINUTE), false, kind);
  }
  const first: any = { status: 'running' };
  await retryInfra(null, first, 'provider', start);
  assert.equal(first.infra_since, start);
});
