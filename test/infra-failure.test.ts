import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from '../src/store/jobs.ts';
import { metrics } from '../src/metrics.ts';
import { INFRA_KINDS, INFRA_RETRY_DELAYS_MS, INFRA_RETRY_LIMIT, PROVIDER_RETRY_WINDOW_MS, classifyProviderError, clipProviderRetryWait, countInfraFailure, infraBackoff, retryInfra } from '../src/agent/infra-failure.ts';
import { UNAVAILABLE_CODES } from '../src/agent/run-states.ts';
import { build, ctx, event } from './helpers/direct.ts';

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
  const retryAt = 1_700_000_102_000;
  const file = join(dir, 'jobs.json');
  const first = new JobStore(file, quiet);
  const job = first.add({ key: 'owner/a#1:ai:ready', label: 'ai:ready', status: 'queued', created: 1_700_000_000_000, infra_retry: 2, infra_kind: 'provider', infra_failures: { provider: 2, ci: 1 }, retry_at: retryAt,
    event: { type: 'issues.labeled', label: 'ai:ready', repository: { full_name: 'owner/a' }, issue: { number: 1 } } } as any);
  await first.persist();
  const second = new JobStore(file, quiet);
  await second.load();
  const stored = second.jobs.get(job.id)!;
  assert.equal(stored.infra_retry, 2);
  assert.equal(stored.infra_kind, 'provider');
  assert.equal(stored.retry_at, retryAt);
  assert.deepEqual(stored.infra_failures, { provider: 2, ci: 1 });
  assert.equal(Object.hasOwn(stored, 'provider_retry_wait'), false);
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

test('a scheduled provider retry persists its exact window and a later provider retry replaces it', async () => {
  const file = join(dir, 'jobs.json');
  const now = 1_700_000_000_000;
  const secondNow = 1_700_100_000_000;
  const first = new JobStore(file, quiet);
  const job = first.add({ key: 'owner/a#1:ai:ready', label: 'ai:ready', status: 'running', created: now,
    event: { type: 'issues.labeled', label: 'ai:ready', repository: { full_name: 'owner/a' }, issue: { number: 1 } } } as any);
  assert.equal(await retryInfra(null, job, 'provider', now), true);
  assert.deepEqual(job.provider_retry_wait, { from: now, until: now + 600_000 });
  assert.equal(job.retry_at, now + 600_000);
  await first.persist();
  const second = new JobStore(file, quiet);
  await second.load();
  const reloaded = second.jobs.get(job.id)!;
  assert.deepEqual(reloaded.provider_retry_wait, { from: now, until: now + 600_000 });
  assert.equal(reloaded.retry_at, now + 600_000);
  assert.equal(await retryInfra(null, reloaded, 'provider', secondNow), true);
  assert.deepEqual(reloaded.provider_retry_wait, { from: secondNow, until: secondNow + 1_800_000 });
  assert.equal(reloaded.retry_at, secondNow + 1_800_000);
});

test('clone and CI retries create no window on fresh jobs and preserve a prior window', async () => {
  const now = 1_700_000_000_000;
  const prior = { from: now - 600_000, until: now };
  for (const kind of ['clone', 'ci'] as const) {
    const fresh: any = { status: 'running' };
    assert.equal(await retryInfra(null, fresh, kind, now), true, kind);
    assert.equal(Object.hasOwn(fresh, 'provider_retry_wait'), false, kind);
    const seeded: any = { status: 'running', provider_retry_wait: { ...prior } };
    assert.equal(await retryInfra(null, seeded, kind, now), true, kind);
    assert.deepEqual(seeded.provider_retry_wait, prior, kind);
  }
});

test('provider exhaustion creates no window on a fresh job and preserves a prior window', async () => {
  const start = 1_700_000_000_000;
  const now = start + PROVIDER_RETRY_WINDOW_MS;
  const prior = { from: start, until: start + 600_000 };
  const fresh: any = { status: 'running', infra_retry: INFRA_RETRY_LIMIT, infra_since: start };
  assert.equal(await retryInfra(null, fresh, 'provider', now), false);
  assert.equal(Object.hasOwn(fresh, 'provider_retry_wait'), false);
  const seeded: any = { status: 'running', infra_retry: INFRA_RETRY_LIMIT, infra_since: start, provider_retry_wait: { ...prior } };
  assert.equal(await retryInfra(null, seeded, 'provider', now), false);
  assert.deepEqual(seeded.provider_retry_wait, prior);
});

const storedJob = (name: string) => new JobStore(join(dir, `${name}.json`), quiet).add({ key: 'owner/a#1:ai:ready', label: 'ai:ready', status: 'running', created: 1_700_000_000_000,
  event: { type: 'issues.labeled', label: 'ai:ready', repository: { full_name: 'owner/a' }, issue: { number: 1 } } } as any);
test('clipProviderRetryWait leaves absent metadata absent', () => {
  const job = storedJob('absent');
  const before = structuredClone(job);
  clipProviderRetryWait(job, 150);
  assert.equal(Object.hasOwn(job, 'provider_retry_wait'), false);
  assert.deepEqual(job, before);
});
test('clipProviderRetryWait caps until to now and keeps same object identity', () => {
  const job = storedJob('cap');
  const window = { from: 100, until: 200 };
  job.provider_retry_wait = window;
  clipProviderRetryWait(job, 150);
  assert.equal(job.provider_retry_wait, window, 'same object identity');
  assert.deepEqual(job.provider_retry_wait, { from: 100, until: 150 });
});
test('clipProviderRetryWait does not extend beyond until', () => {
  const job = storedJob('noextend');
  const window = { from: 100, until: 200 };
  job.provider_retry_wait = window;
  clipProviderRetryWait(job, 250);
  assert.equal(job.provider_retry_wait, window, 'same object identity');
  assert.deepEqual(job.provider_retry_wait, { from: 100, until: 200 });
});
test('clipProviderRetryWait floors until at from', () => {
  const job = storedJob('floor');
  const window = { from: 100, until: 200 };
  job.provider_retry_wait = window;
  clipProviderRetryWait(job, 50);
  assert.equal(job.provider_retry_wait, window, 'same object identity');
  assert.deepEqual(job.provider_retry_wait, { from: 100, until: 100 });
});
test('clipProviderRetryWait does not touch other job fields', () => {
  const job = storedJob('fields');
  job.provider_retry_wait = { from: 100, until: 200 };
  job.infra_retry = 3;
  const before = structuredClone(job);
  clipProviderRetryWait(job, 150);
  assert.deepEqual(job, { ...before, provider_retry_wait: { from: 100, until: 150 } });
});

// A queued job whose provider retry was scheduled by retryInfra, ready to be started directly:
// startJob is called with an explicit now, so no normal queue eligibility (next_try) has to pass.
async function providerWaitJob(extra = {}) {
  const clock = ctx.clock!;
  const { jobs, dispatcher } = await build(extra);
  const job = jobs.add({ key: 'owner/hello#1:ai:ready', label: 'ai:ready', status: 'queued', created: clock,
    event: event('ai:ready', 1) } as any);
  assert.equal(await retryInfra(null, job, 'provider', clock), true);
  assert.deepEqual(job.provider_retry_wait, { from: clock, until: clock + 600_000 });
  return { jobs, dispatcher, job, clock };
}

test('a successful early start ends the provider retry wait at the start time', async () => {
  const { dispatcher, job, clock } = await providerWaitJob();
  const now = clock + 120_000;
  assert.equal(await dispatcher.startJob(job, now), true);
  assert.equal(job.status, 'running');
  assert.ok(job.conversation_id, 'a conversation was started');
  assert.deepEqual(job.provider_retry_wait, { from: clock, until: now });
});

test('a successful late start preserves the original provider retry wait end', async () => {
  const { dispatcher, job, clock } = await providerWaitJob();
  const original = { ...job.provider_retry_wait };
  const now = clock + 900_000; // after the scheduled end (from + 600_000)
  assert.equal(await dispatcher.startJob(job, now), true);
  assert.equal(job.status, 'running');
  assert.ok(job.conversation_id, 'a conversation was started');
  assert.deepEqual(job.provider_retry_wait, original);
});

test('a failed start leaves the provider retry wait unchanged', async () => {
  const { dispatcher, job, clock } = await providerWaitJob();
  const original = { ...job.provider_retry_wait };
  (ctx as any).failStarts = true;
  assert.equal(await dispatcher.startJob(job, clock + 120_000), true);
  assert.notEqual(job.status, 'running');
  assert.deepEqual(job.provider_retry_wait, original);
});

test('a dry run start leaves the provider retry wait unchanged', async () => {
  const { dispatcher, job, clock } = await providerWaitJob({ DRY_RUN: '1' });
  const original = { ...job.provider_retry_wait };
  assert.equal(await dispatcher.startJob(job, clock + 120_000), true);
  assert.equal(job.status, 'dry');
  assert.deepEqual(job.provider_retry_wait, original);
});

