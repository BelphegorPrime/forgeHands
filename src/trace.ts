import { AsyncLocalStorage } from 'node:async_hooks';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import type { Context } from '@opentelemetry/api';
import type { Logger, TraceConfig } from './types.ts';

const names = ['forgejo.webhook', 'dispatch.queue_wait', 'dispatch.job', 'openhands.start'] as const;
export type TraceName = (typeof names)[number];
const results = ['accepted', 'failed', 'dequeued', 'started', 'dry_run', 'error', 'recovered_or_internal'] as const;
export type TraceResult = (typeof results)[number];

export interface TraceSpan {
  context: Context | undefined;
  traceparent(): string | undefined;
  end(result: TraceResult, endTimeMs?: number): void;
}

export interface Tracing {
  enabled: boolean;
  current(): Context | undefined;
  /** The ids of the active span, for log lines; undefined when tracing is off or no span is active. */
  spanIds(): { traceId: string; spanId: string } | undefined;
  run<T>(span: TraceSpan, fn: () => T): T;
  start(name: TraceName, parent?: Context, startTimeMs?: number): TraceSpan;
  shutdown(): Promise<void>;
}

const noSpan: TraceSpan = {
  context: undefined,
  traceparent: () => undefined,
  end: () => {},
};
export const noTracing: Tracing = {
  enabled: false,
  current: () => undefined,
  spanIds: () => undefined,
  run: (_span, fn) => fn(),
  start: () => noSpan,
  shutdown: async () => {},
};

function withExplicitExporterConfig<T>(create: () => T): T {
  // The HTTP exporter snapshots its environment in the constructor and merges headers even with `headers: {}`.
  // Hide its fallback settings only for this synchronous call; never leave process.env changed across an await.
  const saved = Object.entries(process.env).filter(([key]) => key.startsWith('OTEL_EXPORTER_OTLP_'));
  try {
    for (const [key] of saved) delete process.env[key];
    return create();
  } finally {
    for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
  }
}

export async function createTracing(config: TraceConfig, logger?: Logger): Promise<Tracing> {
  if (!config) return noTracing;
  try {
    const [
      { ROOT_CONTEXT, trace, isSpanContextValid },
      { TracerProvider, BatchSpanProcessor },
      { resourceFromAttributes },
      { OTLPTraceExporter },
    ] = await Promise.all([
      import('@opentelemetry/api'),
      import('@opentelemetry/sdk-trace'),
      import('@opentelemetry/resources'),
      import('@opentelemetry/exporter-trace-otlp-proto'),
    ]);
    const url = new URL(config.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error();
    const timeoutMs = Math.min(config.timeoutMs, 2000);
    const agent =
      url.protocol === 'https:' ? new HttpsAgent({ keepAlive: false }) : new HttpAgent({ keepAlive: false });
    let closed = false;
    const connect = agent.createConnection.bind(agent);
    // SDK socket timeouts are inactivity limits. Bound the full lifetime of each non-reused connection as well.
    agent.createConnection = (options, callback) => {
      const socket = connect(options, callback);
      if (socket) {
        if (closed) socket.destroy();
        else {
          const timer = setTimeout(() => socket.destroy(), timeoutMs);
          socket.once('close', () => clearTimeout(timer));
        }
      }
      return socket;
    };
    const exporter = withExplicitExporterConfig(
      () =>
        new OTLPTraceExporter({
          url: config.url,
          headers: {},
          timeoutMillis: timeoutMs,
          httpAgentOptions: async () => agent,
          concurrencyLimit: 9, // One in-flight batch plus up to eight queued batches during shutdown.
        }),
    );
    const processor = new BatchSpanProcessor({
      exporter: {
        export: (spans, done) =>
          queueMicrotask(() => {
            try {
              exporter.export(spans, ({ code }) => done({ code }));
            } catch {
              done({ code: 1 });
            }
          }),
        shutdown: () => exporter.shutdown(),
      },
      maxQueueSize: 256,
      maxExportBatchSize: 32,
      exportTimeoutMillis: timeoutMs,
    });
    const provider = new TracerProvider({
      resource: resourceFromAttributes({ 'service.name': 'forgehands' }),
      spanProcessors: [processor],
    });
    const tracer = provider.getTracer('forgehands');
    const scope = new AsyncLocalStorage<Context | undefined>();
    const localContexts = new WeakSet<Context>();
    let shutdown: Promise<void> | undefined;
    return {
      enabled: true,
      current: () => scope.getStore(),
      spanIds() {
        const context = scope.getStore();
        const span = context && trace.getSpanContext(context);
        return span && isSpanContextValid(span) ? { traceId: span.traceId, spanId: span.spanId } : undefined;
      },
      run: (span, fn) => scope.run(span.context, fn),
      start(name, parent, startTimeMs) {
        if (shutdown || !names.includes(name)) return noSpan;
        // Only trust contexts minted here; do not pick up remote trace IDs, tracestate, or baggage.
        const span = tracer.startSpan(
          name,
          { startTime: startTimeMs },
          parent && localContexts.has(parent) ? parent : ROOT_CONTEXT,
        );
        const context = trace.setSpanContext(ROOT_CONTEXT, span.spanContext());
        localContexts.add(context);
        const { traceId, spanId, traceFlags } = span.spanContext();
        let ended = false;
        return {
          context,
          traceparent: () => `00-${traceId}-${spanId}-${traceFlags.toString(16).padStart(2, '0')}`,
          end(result, endTimeMs) {
            if (ended) return;
            ended = true;
            if (!results.includes(result)) return;
            span.setAttribute('forgehands.result', result);
            span.end(endTimeMs);
          },
        };
      },
      shutdown() {
        return (shutdown ??= new Promise<void>((resolve) => {
          const timer = setTimeout(finish, timeoutMs);
          function finish() {
            clearTimeout(timer);
            closed = true;
            agent.destroy();
            resolve();
          }
          void provider.shutdown().then(finish, finish);
        }));
      },
    };
  } catch {
    logger?.error('tracing: initialization failed; tracing disabled');
    return noTracing;
  }
}
