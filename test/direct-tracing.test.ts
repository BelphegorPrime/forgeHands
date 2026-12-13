// @ts-nocheck -- the scenario uses loose fixture envelopes; src/ is checked strictly.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Context } from '@opentelemetry/api';
import { CLONE_BREAKER_HOLD_MS } from '../src/agent/clone-breaker.ts';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { loadConfig } from '../src/config.ts';
import { createApp } from '../src/server/app.ts';
import { DeliveryStore } from '../src/store/deliveries.ts';
import { JobStore } from '../src/store/jobs.ts';
import type { Tracing, TraceName, TraceResult } from '../src/trace.ts';
import type { TraceConfig } from '../src/types.ts';
import { env, quiet, repo } from './helpers/direct.ts';

interface Recorded {
  name: TraceName;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  start: number;
  end?: number;
  result?: TraceResult;
}

// A Tracing that keeps what the code under test started, so parents and timings can be asserted without an exporter.
class RecordingTracing implements Tracing {
  enabled = true;
  spans: Recorded[] = [];
  private scope = new AsyncLocalStorage<Context | undefined>();
  private contexts = new WeakMap<object, { traceId: string; spanId: string }>();
  private readonly clock: () => number;
  constructor(clock: () => number) {
    this.clock = clock;
  }
  current() {
    return this.scope.getStore();
  }
  run<T>(span: { context: Context | undefined }, fn: () => T): T {
    return this.scope.run(span.context, fn);
  }
  start(name: TraceName, parent?: Context, startTimeMs?: number) {
    const parentIds = parent ? this.contexts.get(parent as object) : undefined;
    const traceId = parentIds?.traceId ?? randomBytes(16).toString('hex');
    const spanId = randomBytes(8).toString('hex');
    const context = { traceId, spanId } as unknown as Context;
    this.contexts.set(context as object, { traceId, spanId });
    const record: Recorded = {
      name,
      traceId,
      spanId,
      ...(parentIds ? { parentSpanId: parentIds.spanId } : {}),
      start: startTimeMs ?? this.clock(),
    };
    this.spans.push(record);
    let ended = false;
    const clock = this.clock;
    return {
      context,
      traceparent: () => `00-${traceId}-${spanId}-01`,
      end(result: TraceResult, endTimeMs?: number) {
        if (ended) return;
        ended = true;
        record.result = result;
        record.end = endTimeMs ?? clock();
      },
    };
  }
  async shutdown() {}
}

async function setup(
  t: TestContext,
  tracing: Tracing,
  extra: Record<string, string> = {},
  clock = { at: 1_000_000 },
) {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-direct-trace-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const calls: { method: string; path: string; headers: Record<string, string>; body: unknown }[] = [];
  const states = new Map<string, string>();
  const start = { status: 201, body: undefined as unknown, throws: false, delay: 0 };
  const send = async (url: string, request: { method: string; headers: Record<string, string>; body?: string }) => {
    const path = new URL(url).pathname;
    calls.push({
      method: request.method,
      path,
      headers: request.headers,
      body: request.body ? JSON.parse(request.body) : undefined,
    });
    if (request.method === 'POST' && path === '/api/conversations') {
      if (start.delay) clock.at += start.delay;
      if (start.throws) throw new Error('provider-error-canary leaked');
      if (start.body !== undefined)
        return { ok: start.status < 300, status: start.status, json: async () => start.body };
      return { ok: start.status < 300, status: start.status, json: async () => ({ id: 'conv-' + calls.length }) };
    }
    const id = path.split('/').pop()!;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        execution_status: states.get(id) || 'running',
        metrics: null,
        stats: { usage_to_metrics: { default: { accumulated_cost: 0 } } },
      }),
    };
  };
  const config = loadConfig(
    env({
      DATA_FILE: join(dir, 'deliveries.json'),
      MAX_CONCURRENT: '2',
      MAX_CONCURRENT_PER_TIER: '2',
      ...extra,
    }),
  );
  const jobs = new JobStore(join(dir, 'jobs.json'));
  await jobs.load();
  const dispatcher = new Dispatcher(config, jobs, send, quiet, () => clock.at, undefined, tracing);
  const store = new DeliveryStore(config.dataFile);
  const server = createApp(config, store, undefined, quiet, dispatcher);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/webhooks/forgejo`;
  const post = async (number: number, delivery: string, signed = true) => {
    const raw = JSON.stringify({
      action: 'opened',
      sender: { login: 'marcel' },
      repository: { full_name: repo },
      number,
      issue: { number, body: 'body-canary-value', labels: [{ name: 'ai:ready' }] },
    });
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-forgejo-event': 'issues',
      'x-gitea-delivery': delivery,
    };
    if (signed) headers['x-forgejo-signature'] = createHmac('sha256', config.forgejoSecret).update(raw).digest('hex');
    const response = await fetch(url, { method: 'POST', body: raw, headers });
    return { code: response.status, body: (await response.json()) as { status: string } };
  };
  return { dir, config, jobs, dispatcher, clock, calls, post, start, server, send };
}

const named = (tracing: RecordingTracing, name: TraceName) => tracing.spans.filter((span) => span.name === name);

const traceConfig = (settings: NodeJS.ProcessEnv): NonNullable<TraceConfig> => {
  const config = loadConfig(env(settings));
  assert.equal(config.mode, 'direct');
  assert.ok(config.tracing, 'tracing is configured');
  return config.tracing;
};

interface CollectorSpan {
  name: string;
  traceId: string;
  spanId: string;
  parentId: string;
}

// The Collector debug exporter writes one `Span #n` block per span; parse those blocks so ancestry can be checked.
const collectorSpans = (log: string): CollectorSpan[] =>
  log.split(/^\s*Span #\d+\s*$/m).flatMap((record) => {
    const field = (label: string) => record.match(new RegExp(`^\\s*${label}\\s*:\\s*(\\S+)\\s*$`, 'm'))?.[1];
    const traceId = field('Trace ID');
    const spanId = field('ID');
    const name = field('Name');
    if (!traceId || !spanId || !name) return [];
    return [{ name, traceId, spanId, parentId: field('Parent ID') ?? '' }];
  });

const chainComplete = (spans: CollectorSpan[], traceId: string) =>
  ['forgejo.webhook', 'dispatch.queue_wait', 'dispatch.job', 'openhands.start'].every((name) =>
    spans.some((span) => span.traceId === traceId && span.name === name),
  );

test('two accepted deliveries keep separate traces across queue wait, dispatch and start', async (t) => {
  const clock = { at: 1_000_000 };
  const tracing = new RecordingTracing(() => clock.at);
  const h = await setup(t, tracing, {}, clock);
  await h.dispatcher.changeControl('pause', {}, 'trace test');
  assert.deepEqual((await h.post(1, 'd1')).body, { status: 'queued', delivery_id: 'd1' });
  assert.deepEqual((await h.post(2, 'd2')).body, { status: 'queued', delivery_id: 'd2' });
  assert.equal(h.jobs.list('queued').length, 2);

  h.clock.at += 5_000;
  h.start.delay = 25;
  await h.dispatcher.changeControl('resume', {}, 'trace test');
  await h.dispatcher.tick();
  assert.equal(h.jobs.list('running').length, 2, 'both held tickets started');

  const webhooks = named(tracing, 'forgejo.webhook');
  assert.equal(webhooks.length, 2);
  assert.deepEqual(
    webhooks.map((span) => span.result),
    ['accepted', 'accepted'],
  );
  assert.notEqual(webhooks[0].traceId, webhooks[1].traceId, 'each delivery owns a trace');

  const queueWaits = named(tracing, 'dispatch.queue_wait');
  const dispatches = named(tracing, 'dispatch.job');
  const starts = named(tracing, 'openhands.start');
  assert.equal(queueWaits.length, 2);
  assert.equal(dispatches.length, 2);
  assert.equal(starts.length, 2);

  for (let i = 0; i < 2; i++) {
    assert.equal(queueWaits[i].traceId, webhooks[i].traceId);
    assert.equal(queueWaits[i].parentSpanId, webhooks[i].spanId);
    assert.equal(dispatches[i].traceId, webhooks[i].traceId);
    assert.equal(dispatches[i].parentSpanId, queueWaits[i].spanId);
    assert.equal(dispatches[i].result, 'started');
    assert.equal(starts[i].traceId, webhooks[i].traceId);
    assert.equal(starts[i].parentSpanId, dispatches[i].spanId);
    assert.equal(starts[i].result, 'started');
    assert.equal(queueWaits[i].start, 1_000_000, 'queue wait begins at enqueue');
    assert.ok(queueWaits[i].end! >= 1_005_000, 'queue wait ends at the captured dispatch attempt');
    const queueMs = queueWaits[i].end! - queueWaits[i].start;
    const apiMs = starts[i].end! - starts[i].start;
    assert.ok(queueMs >= 5_000 && queueMs <= 5_050, 'the hold is included in the queue wait');
    assert.equal(apiMs, 25, `API timing is separate from queue wait (${apiMs}, queue ${queueMs})`);
    assert.ok(apiMs < queueMs);
  }

  const startCalls = h.calls.filter((call) => call.method === 'POST' && call.path === '/api/conversations');
  assert.equal(startCalls.length, 2);
  for (let i = 0; i < 2; i++) assert.equal(startCalls[i].headers.traceparent, `00-${starts[i].traceId}-${starts[i].spanId}-01`);
  for (const call of h.calls.filter((call) => call.method !== 'POST')) assert.equal(call.headers.traceparent, undefined);

  const ledger = await readFile(join(h.dir, 'jobs.json'), 'utf8');
  assert.doesNotMatch(ledger, /traceparent|trace_id|span_id/i);
});

test('rejected and duplicate deliveries emit no webhook span', async (t) => {
  const tracing = new RecordingTracing(() => 0);
  const h = await setup(t, tracing);
  await h.dispatcher.changeControl('pause', {}, 'trace test');
  assert.equal((await h.post(1, 'd1', false)).code, 401);
  assert.equal(named(tracing, 'forgejo.webhook').length, 0);
  const accepted = await h.post(1, 'd1');
  assert.equal(accepted.body.status, 'queued', JSON.stringify(accepted));
  assert.equal((await h.post(1, 'd1')).body.status, 'duplicate');
  assert.equal(named(tracing, 'forgejo.webhook').length, 1, 'only the newly claimed delivery is traced');
});

test('a job recovered after restart starts a new root and reports recovered_or_internal', async (t) => {
  const enqueue = new RecordingTracing(() => 0);
  const h = await setup(t, enqueue);
  await h.dispatcher.changeControl('pause', {}, 'trace test');
  const before = h.clock.at;
  assert.equal((await h.post(1, 'd1')).body.status, 'queued');
  const recovered = new RecordingTracing(() => 0);
  const snapshot = join(h.dir, 'restarted-jobs.json');
  await copyFile(join(h.dir, 'jobs.json'), snapshot);
  const restoredJobs = new JobStore(snapshot);
  await restoredJobs.load();
  const restarted = new Dispatcher(h.config, restoredJobs, h.send, quiet, () => h.clock.at, undefined, recovered);
  assert.equal(restoredJobs.list('queued').length, 1);
  h.clock.at += 1_000;
  await restarted.changeControl('resume', {}, 'trace test');
  await restarted.tick();
  assert.equal(restoredJobs.list('running').length, 1);

  assert.equal(named(recovered, 'dispatch.queue_wait').length, 0, 'no queue duration is fabricated');
  const job = named(recovered, 'dispatch.job')[0];
  assert.ok(job);
  assert.equal(job.parentSpanId, undefined, 'dispatch is a root after restart');
  assert.equal(job.start, before + 1_000);
  assert.equal(job.result, 'recovered_or_internal');
  const start = named(recovered, 'openhands.start')[0];
  assert.ok(start);
  assert.equal(start.parentSpanId, job.spanId);
  assert.equal(start.traceId, job.traceId);
  assert.equal(start.result, 'started');
});

test('dry run ends dispatch dry_run and starts no OpenHands span', async (t) => {
  const tracing = new RecordingTracing(() => 0);
  const h = await setup(t, tracing, { DRY_RUN: '1' });
  await h.dispatcher.changeControl('pause', {}, 'trace test');
  await h.post(1, 'd1');
  await h.dispatcher.changeControl('resume', {}, 'trace test');
  await h.dispatcher.tick();
  assert.equal(named(tracing, 'dispatch.job')[0]?.result, 'dry_run');
  assert.equal(named(tracing, 'openhands.start').length, 0);
  assert.equal(h.calls.filter((call) => call.method === 'POST').length, 0);
});

for (const [label, configure] of [
  ['non-2xx', (start: { status: number }) => (start.status = 503)],
  ['invalid response', (start: { body: unknown }) => (start.body = {})],
  ['network failure', (start: { throws: boolean }) => (start.throws = true)],
] as const) {
  test(`${label} ends both dispatch and start as error without exception text`, async (t) => {
    const tracing = new RecordingTracing(() => 0);
    const h = await setup(t, tracing);
    configure(h.start as never);
    await h.dispatcher.changeControl('pause', {}, 'trace test');
    await h.post(1, 'd1');
    await h.dispatcher.changeControl('resume', {}, 'trace test');
    await h.dispatcher.tick();
    const job = named(tracing, 'dispatch.job')[0];
    const start = named(tracing, 'openhands.start')[0];
    assert.equal(job?.result, 'error');
    assert.equal(start?.result, 'error');
    assert.deepEqual(Object.keys(job).sort(), ['end', 'name', 'parentSpanId', 'result', 'spanId', 'start', 'traceId']);
    assert.doesNotMatch(JSON.stringify(tracing.spans), /provider-error-canary/);
  });
}

test('clone-trial confirmation failure ends dispatch as error after a successful start', async (t) => {
  const tracing = new RecordingTracing(Date.now);
  const h = await setup(t, tracing);
  for (const [conversation, repository] of [
    ['failure-1', 'owner/a'],
    ['failure-2', 'owner/a'],
    ['failure-3', 'owner/b'],
  ]) {
    await h.dispatcher.reportCloneFailure({ class: 'clone_failed', repository, conversation }, repository);
  }
  assert.equal(h.dispatcher.cloneBreaker.state(), 'open');
  assert.equal((await h.post(1, 'd1')).code, 202);
  h.clock.at += CLONE_BREAKER_HOLD_MS + 1;
  const confirmation = t.mock.method(h.dispatcher, 'confirmCloneTrial', async () => {
    throw new Error('clone-trial confirmation write failed');
  });
  await h.dispatcher.tick();
  assert.equal(confirmation.mock.callCount(), 1);
  assert.equal(h.jobs.list()[0]?.error, 'clone-trial confirmation write failed');
  assert.equal(named(tracing, 'openhands.start')[0]?.result, 'started');
  assert.equal(named(tracing, 'dispatch.job')[0]?.result, 'error');
});

async function hangingReceiver(t: TestContext) {
  const requests: Buffer[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => requests.push(Buffer.concat(chunks)));
    void res; // never answer: the exporter must not hold the webhook or the start
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { requests, endpoint: `http://127.0.0.1:${address.port}` };
}

test('a hanging OTLP receiver never delays the webhook or the conversation start and sees no canaries', async (t) => {
  const { createTracing } = await import('../src/trace.ts');
  const { requests, endpoint } = await hangingReceiver(t);
  const tracing = await createTracing({ url: `${endpoint}/v1/traces`, timeoutMs: 100 });
  assert.equal(tracing.enabled, true);
  const h = await setup(t, tracing, {
    OPENHANDS_API_KEY: 'api-key-canary-value',
    AGENT_SECRETS: 'PROVIDER_TOKEN',
    PROVIDER_TOKEN: 'secret-canary-value',
  });
  await h.dispatcher.changeControl('pause', {}, 'trace test');

  let at = performance.now();
  assert.equal((await h.post(1, 'd1')).body.status, 'queued');
  assert.ok(performance.now() - at < 1_000, 'webhook response does not wait for the exporter');
  h.start.throws = true;
  await h.dispatcher.changeControl('resume', {}, 'trace test');
  at = performance.now();
  await h.dispatcher.tick();
  assert.ok(performance.now() - at < 1_000, 'start attempt finishes before the exporter settles');
  assert.equal(h.jobs.list()[0]?.error, 'provider-error-canary leaked');
  assert.equal(requests.length, 0, 'nothing was exported before shutdown');

  const started = performance.now();
  await tracing.shutdown();
  assert.ok(performance.now() - started < 1_500, 'shutdown is bounded by the configured timeout');
  const exported = Buffer.concat(requests).toString('latin1');
  assert.ok(exported.includes('forgejo.webhook'));
  for (const canary of ['api-key-canary-value', 'secret-canary-value', 'body-canary-value', 'provider-error-canary'])
    assert.ok(!exported.includes(canary), `${canary} must not appear in exports`);
});

test(
  'real Collector receives the dispatch trace',
  { skip: !process.env.OTEL_SMOKE_ENDPOINT },
  async (t) => {
    const { createTracing } = await import('../src/trace.ts');
    const tracing = await createTracing(traceConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_SMOKE_ENDPOINT }));
    assert.equal(tracing.enabled, true);
    const h = await setup(t, tracing);
    await h.dispatcher.changeControl('pause', {}, 'trace test');
    await h.post(1, 'd1');
    await h.post(2, 'd2');
    await h.dispatcher.changeControl('resume', {}, 'trace test');
    await h.dispatcher.tick();
    const starts = h.calls
      .filter((call) => call.method === 'POST' && call.path === '/api/conversations')
      .map((call) => {
        const [, traceId, spanId] = call.headers.traceparent!.split('-');
        return { traceId, spanId };
      });
    assert.equal(new Set(starts.map((start) => start.traceId)).size, 2);
    await tracing.shutdown();

    const log = process.env.OTEL_SMOKE_COLLECTOR_LOG;
    if (!log) {
      t.diagnostic('Export attempted; check the Collector debug log for receipt');
      return;
    }

    // Export is fire-and-forget, so wait a bounded time for both four-span chains instead of racing the log.
    const deadline = performance.now() + 5_000;
    let spans: CollectorSpan[] = [];
    do {
      spans = collectorSpans(await readFile(log, 'utf8'));
      if (starts.every((start) => chainComplete(spans, start.traceId))) break;
      await delay(50);
    } while (performance.now() < deadline);

    for (const { traceId, spanId } of starts) {
      for (const name of ['forgejo.webhook', 'dispatch.queue_wait', 'dispatch.job', 'openhands.start'])
        assert.ok(
          spans.some((span) => span.traceId === traceId && span.name === name),
          `Collector log has ${name} for trace ${traceId}`,
        );
      const own = spans.filter((span) => span.traceId === traceId);
      const webhook = own.find((span) => span.name === 'forgejo.webhook')!;
      const queue = own.find((span) => span.name === 'dispatch.queue_wait')!;
      const dispatch = own.find((span) => span.name === 'dispatch.job')!;
      const start = own.find((span) => span.name === 'openhands.start')!;
      assert.match(webhook.parentId, /^0*$/, 'the webhook span is a trace root');
      assert.equal(queue.parentId, webhook.spanId, 'queue wait is a child of the webhook');
      assert.equal(dispatch.parentId, queue.spanId, 'dispatch is a child of the queue wait');
      assert.equal(start.parentId, dispatch.spanId, 'start is a child of dispatch');
      assert.equal(start.spanId, spanId, 'the exported start span is the outbound traceparent span');
    }
  },
);
