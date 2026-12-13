import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { type TestContext, test } from 'node:test';
import { setTimeout as delay, setImmediate } from 'node:timers/promises';
import { loadConfig } from '../src/config.ts';
import type { TraceConfig } from '../src/types.ts';
import { env } from './helpers/direct.ts';

function traceConfig(settings: NodeJS.ProcessEnv): TraceConfig {
  const config = loadConfig(env(settings));
  assert.equal(config.mode, 'direct');
  return config.tracing;
}

async function receiver(t: TestContext, status?: number) {
  const requests: { path: string | undefined; headers: IncomingHttpHeaders; body: Buffer }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
    if (status !== undefined) res.writeHead(status, { 'content-type': 'application/x-protobuf' }).end();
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

function withEnv(t: TestContext, settings: Record<string, string>) {
  for (const [key, value] of Object.entries(settings)) {
    const prev = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    });
  }
}

test('trace-specific settings take precedence and the timeout is capped', () => {
  const generic = { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://example.test/prefix/' };
  assert.deepEqual(traceConfig(generic), { url: 'https://example.test/prefix/v1/traces', timeoutMs: 2000 });
  assert.deepEqual(traceConfig({ ...generic, OTEL_EXPORTER_OTLP_TIMEOUT: '250' }), {
    url: 'https://example.test/prefix/v1/traces',
    timeoutMs: 250,
  });
  assert.deepEqual(
    traceConfig({
      ...generic,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://other.test/custom',
      OTEL_TRACES_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
      OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/protobuf',
      OTEL_EXPORTER_OTLP_TIMEOUT: 'invalid',
      OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: '5000',
    }),
    { url: 'https://other.test/custom', timeoutMs: 2000 },
  );
});

test('invalid tracing settings name only the setting and expected form', () => {
  for (const [setting, values] of Object.entries({
    OTEL_TRACES_EXPORTER: ['private-exporter', 'otlp,private-exporter'],
    OTEL_EXPORTER_OTLP_PROTOCOL: ['grpc', 'http/json'],
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: ['grpc'],
    OTEL_EXPORTER_OTLP_TIMEOUT: ['0', '-1', '1.5', 'private-timeout'],
    OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: ['0', '1.5'],
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: [
      'ftp://example.test/private',
      'https://user:private@example.test/',
      'https://example.test/?private',
      'https://example.test/#private',
      'https://example.test/?',
      'https://example.test/#',
    ],
  })) {
    for (const value of values) {
      assert.throws(
        () => traceConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://example.test', [setting]: value }),
        (err) => {
          assert.ok(err instanceof Error);
          assert.ok(err.message.startsWith(`${setting} must be `));
          assert.doesNotMatch(err.message, /private|example\.test/);
          return true;
        },
      );
    }
  }
});

test('default and disabled overrides send zero requests even with SDK environment endpoints', async (t) => {
  const { endpoint, requests } = await receiver(t, 200);
  const configured = { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint };
  withEnv(t, configured);
  for (const settings of [
    {},
    { ...configured, OTEL_SDK_DISABLED: 'true' },
    { ...configured, OTEL_TRACES_EXPORTER: 'none' },
  ]) {
    const config = traceConfig(settings);
    assert.equal(config, null);
    const { createTracing } = await import('../src/trace.ts');
    const tracing = await createTracing(config);
    assert.equal(tracing.enabled, false);
    const span = tracing.start('forgejo.webhook');
    tracing.run(span, () => assert.equal(tracing.current(), undefined));
    span.end('accepted');
    assert.equal(span.traceparent(), undefined);
    await tracing.shutdown();
  }
  assert.equal(requests.length, 0);
});

test('Webhook Mode ignores tracing settings and initialization failures fall back without logging raw values', async () => {
  const config = loadConfig({
    ALLOWED_REPOS: 'owner/repo',
    FORGE_WEBHOOK_SECRET: 'forge-webhook-test-secret',
    OPENHANDS_WEBHOOK_SECRET: 'openhands-webhook-test-secret',
    OPENHANDS_WEBHOOK_URL: 'https://openhands.example.test/hooks',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'private-canary',
  });
  assert.equal(config.mode, 'webhook');
  assert.ok(!('tracing' in config));
  const { createTracing, noTracing } = await import('../src/trace.ts');
  const diagnostics: unknown[][] = [];
  assert.equal(
    await createTracing({ url: 'private-canary', timeoutMs: 100 }, { error: (...args) => diagnostics.push(args) }),
    noTracing,
  );
  assert.deepEqual(diagnostics, [['tracing: initialization failed; tracing disabled']]);
});

// Decode just the protobuf wire types used by the OTLP messages we assert on.
function fields(body: Buffer): [number, Buffer][] {
  let at = 0;
  function varint() {
    let n = 0;
    for (let shift = 0; ; shift += 7) {
      const b = body.readUInt8(at++);
      if (b < 128) return n + b * 2 ** shift;
      n += (b & 127) * 2 ** shift;
    }
  }
  const result: [number, Buffer][] = [];
  while (at < body.length) {
    const key = varint();
    let start = at;
    switch (key & 7) {
      case 0:
        varint();
        break;
      case 1:
        at += 8;
        break;
      case 2: {
        const len = varint();
        start = at;
        at += len;
        break;
      }
      case 5:
        at += 4;
        break;
      default:
        assert.fail('unexpected OTLP wire type');
    }
    assert.ok(at <= body.length);
    result.push([key >> 3, body.subarray(start, at)]);
  }
  return result;
}
const select = (body: Buffer, field: number) =>
  fields(body)
    .filter(([key]) => key === field)
    .map(([, value]) => value);
function one(body: Buffer, field: number) {
  const values = select(body, field);
  assert.equal(values.length, 1, `OTLP field ${field}`);
  return values[0]!;
}
const attributes = (body: Buffer, field: number) =>
  select(body, field).map((kv) => [one(kv, 1).toString(), one(one(kv, 2), 1).toString()]);

test('exports only allowlisted protobuf metadata and isolates concurrent scopes', async (t) => {
  const { endpoint, requests } = await receiver(t, 200);
  withEnv(t, {
    OTEL_EXPORTER_OTLP_HEADERS: 'authorization=generic-canary',
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-private=trace-canary',
    OTEL_RESOURCE_ATTRIBUTES: 'user.id=resource-canary',
    OTEL_SERVICE_NAME: 'service-canary',
    OTEL_PROPAGATORS: 'baggage',
    OTEL_TRACES_SAMPLER: 'always_off',
  });
  const { createTracing } = await import('../src/trace.ts');
  const tracing = await createTracing(traceConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: endpoint }));
  assert.equal(tracing.enabled, true);
  t.after(() => tracing.shutdown());
  const a = tracing.start('forgejo.webhook');
  const b = tracing.start('dispatch.job');
  const start = Date.now() - 10;
  await Promise.all([
    tracing.run(a, async () => {
      await setImmediate();
      assert.equal(tracing.current(), a.context);
      const child = tracing.start('openhands.start', tracing.current(), start);
      assert.match(child.traceparent()!, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
      assert.equal(child.traceparent()!.split('-')[1], a.traceparent()!.split('-')[1]);
      child.end('started', start + 5);
    }),
    tracing.run(b, async () => {
      await setImmediate();
      assert.equal(tracing.current(), b.context);
      const root = tracing.start('dispatch.queue_wait');
      assert.notEqual(root.traceparent()!.split('-')[1], b.traceparent()!.split('-')[1]);
      root.end('dequeued');
    }),
  ]);
  assert.equal(tracing.current(), undefined);
  a.end('accepted');
  b.end('dry_run');
  tracing.start('forgejo.webhook').end('failed');
  tracing.start('dispatch.job').end('recovered_or_internal');
  tracing.start('dispatch.job').end('error');
  tracing.start('private-canary' as never).end('accepted');
  tracing.start('openhands.start').end('private-canary' as never);
  assert.equal(requests.length, 0);
  await tracing.shutdown();
  assert.equal(requests.length, 1);
  const { path, headers, body } = requests[0]!;
  assert.equal(path, '/v1/traces');
  assert.equal(headers['content-type'], 'application/x-protobuf');
  assert.equal(headers.authorization, undefined);
  assert.equal(headers['x-private'], undefined);
  const resourceSpans = one(body, 1);
  assert.deepEqual(attributes(one(resourceSpans, 1), 1), [['service.name', 'forgehands']]);
  const scopeSpans = one(resourceSpans, 2);
  assert.deepEqual(
    fields(one(scopeSpans, 1)).map(([key, value]) => [key, value.toString()]),
    [[1, 'forgehands']],
  );
  assert.deepEqual(
    select(scopeSpans, 2).map((span) => {
      for (const field of [3, 11, 13]) assert.equal(select(span, field).length, 0);
      assert.equal(select(one(span, 15), 2).length, 0);
      const name = one(span, 5).toString();
      if (name === 'openhands.start') {
        assert.equal(one(span, 4).toString('hex'), a.traceparent()!.split('-')[2]);
        assert.equal(one(span, 7).readBigUInt64LE(), BigInt(start) * 1_000_000n);
        assert.equal(one(span, 8).readBigUInt64LE(), BigInt(start + 5) * 1_000_000n);
      }
      return [name, attributes(span, 9)];
    }),
    [
      ['openhands.start', [['forgehands.result', 'started']]],
      ['dispatch.queue_wait', [['forgehands.result', 'dequeued']]],
      ['forgejo.webhook', [['forgehands.result', 'accepted']]],
      ['dispatch.job', [['forgehands.result', 'dry_run']]],
      ['forgejo.webhook', [['forgehands.result', 'failed']]],
      ['dispatch.job', [['forgehands.result', 'recovered_or_internal']]],
      ['dispatch.job', [['forgehands.result', 'error']]],
    ],
  );
});

for (const status of [500, undefined]) {
  test(`collector ${status === undefined ? 'hang' : 'failure'} leaves span creation nonblocking and shutdown bounded`, async (t) => {
    const { endpoint, requests } = await receiver(t, status);
    const { createTracing } = await import('../src/trace.ts');
    const tracing = await createTracing({ url: `${endpoint}/v1/traces`, timeoutMs: 100 });
    for (let i = 0; i < 300; i++) tracing.start('openhands.start').end('error');
    assert.equal(requests.length, 0);
    const start = performance.now();
    const shutdown = tracing.shutdown();
    assert.equal(tracing.shutdown(), shutdown);
    await shutdown;
    assert.ok(performance.now() - start < 1000, 'shutdown exceeded its time budget');
    assert.ok(requests.length > 0);
    const batches = requests.map(({ body }) => select(one(one(body, 1), 2), 2).length);
    assert.ok(batches.every((n) => n <= 32));
    assert.ok(batches.reduce((sum, n) => sum + n, 0) <= 256 + 32);
  });
}

test('real Collector receives the exact trace span', { skip: !process.env.OTEL_SMOKE_ENDPOINT }, async (t) => {
  const log = process.env.OTEL_SMOKE_COLLECTOR_LOG;
  const { createTracing } = await import('../src/trace.ts');
  const tracing = await createTracing(traceConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_SMOKE_ENDPOINT }));
  assert.equal(tracing.enabled, true);
  t.after(() => tracing.shutdown());
  const span = tracing.start('openhands.start');
  const header = span.traceparent();
  assert.match(header ?? '', /^00-[a-f0-9]{32}-[a-f0-9]{16}-[a-f0-9]{2}$/);
  const [, traceId, spanId] = header!.split('-');
  span.end('started');
  await tracing.shutdown();

  // Endpoint-only callers check the fresh Collector's debug output independently.
  if (!log) {
    t.diagnostic('Export attempted; check the Collector debug log for receipt');
    return;
  }

  // The fail-open exporter cannot report unsuccessful delivery via shutdown. Require the exact new span on the collector side.
  const deadline = performance.now() + 5_000;
  do {
    const received = await readFile(log, 'utf8');
    const spans = received.split(/^\s*Span #\d+\s*$/m);
    if (
      spans.some(
        (record) =>
          new RegExp('^\\s*Trace ID\\s*:\\s*' + traceId + '\\s*$', 'm').test(record) &&
          new RegExp('^\\s*ID\\s*:\\s*' + spanId + '\\s*$', 'm').test(record) &&
          /^\s*Name\s*:\s*openhands\.start\s*$/m.test(record),
      )
    ) {
      t.diagnostic('Collector received openhands.start for the exact generated trace and span IDs');
      return;
    }
    await delay(50);
  } while (performance.now() < deadline);
  assert.fail('Collector debug log did not contain the exact generated openhands.start span');
});
