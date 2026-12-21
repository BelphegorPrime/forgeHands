import type { LogLevel } from '../types.ts';
import { redact } from '../utils/redact.ts';

export type LogFields = Record<string, unknown>;

/** Receives one finished JSON line. The sink picks the stream; a level is passed for that decision only. */
export interface LogSink {
  write(line: string, level: LogLevel): void;
}

export interface SpanIds {
  traceId: string;
  spanId: string;
}

/** Anything that can say which span is active now. `noTracing` answers undefined, so no ids are written. */
export interface SpanSource {
  spanIds(): SpanIds | undefined;
}

/** A drop-in for the `Logger` shape: `error` and `log` take console-style arguments, so existing call sites keep working. */
export interface StructuredLogger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  log(...args: unknown[]): void;
  /** Adds trace_id and span_id to lines written while a span is active. */
  bindTracing(source: SpanSource): void;
}

export interface LoggerOptions {
  sink: LogSink;
  level: LogLevel;
  now?: () => Date;
}

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
// Field names that never reach a log line, whatever code passes them. Matched on the lowercase name.
const SECRET_NAME = /token|secret|password|authorization|cookie|credential|api_?key/;
const MAX_DEPTH = 4;

function clean(value: unknown, depth: number): unknown {
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (value === null || typeof value !== 'object' || depth >= MAX_DEPTH) return value;
  if (Array.isArray(value)) return value.map((item) => clean(item, depth + 1));
  const out: LogFields = {};
  for (const [key, inner] of Object.entries(value)) {
    out[key] = SECRET_NAME.test(key.toLowerCase()) ? '[redacted]' : clean(inner, depth + 1);
  }
  return out;
}

// Strings become the message, objects merge into the fields, other values are appended to the message. Errors keep their name and message only: stacks and causes stay out.
function split(args: unknown[]): { msg: string; fields: LogFields } {
  const parts: string[] = [];
  const fields: LogFields = {};
  for (const arg of args) {
    if (arg instanceof Error) parts.push(`${arg.name}: ${arg.message}`);
    else if (arg !== null && typeof arg === 'object' && !Array.isArray(arg)) Object.assign(fields, clean(arg, 1));
    else parts.push(typeof arg === 'string' ? arg : String(arg));
  }
  // Messages carry forge and OpenHands error text, which can hold a token; the same masking as the run history applies.
  return { msg: redact(parts.join(' ')), fields };
}

export function createLogger({ sink, level, now = () => new Date() }: LoggerOptions): StructuredLogger {
  const threshold = RANK[level];
  let spans: SpanSource = { spanIds: () => undefined };

  function emit(lineLevel: LogLevel, args: unknown[]): void {
    if (RANK[lineLevel] < threshold) return;
    const { msg, fields } = split(args);
    // Reserved keys come last, so a field can never replace the time, the level or the trace ids.
    let line: string;
    try {
      const ids = spans.spanIds();
      line = JSON.stringify({
        ...fields,
        time: now().toISOString(),
        level: lineLevel,
        msg,
        ...(ids ? { trace_id: ids.traceId, span_id: ids.spanId } : {}),
      });
    } catch {
      // A value that cannot be serialised (a cycle, a BigInt) must not stop the caller.
      line = JSON.stringify({ time: now().toISOString(), level: lineLevel, msg, serialize_error: true });
    }
    try {
      sink.write(line + '\n', lineLevel);
    } catch {
      // The sink failed; the caller goes on as if the line was written.
    }
  }

  return {
    debug: (...args) => emit('debug', args),
    info: (...args) => emit('info', args),
    warn: (...args) => emit('warn', args),
    error: (...args) => emit('error', args),
    log: (...args) => emit('info', args),
    bindTracing(source) {
      spans = source;
    },
  };
}
