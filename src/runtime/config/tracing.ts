import type { TraceConfig } from '../../types.ts';

const TRACE_TIMEOUT_CAP_MS = 2000;

export function parseTracing(env: NodeJS.ProcessEnv): TraceConfig {
  if (env.OTEL_SDK_DISABLED?.trim().toLowerCase() === 'true' || env.OTEL_TRACES_EXPORTER?.trim() === 'none')
    return null;
  const endpoint = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim();
  const rawUrl = endpoint || env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!rawUrl) return null;

  const exporter = env.OTEL_TRACES_EXPORTER?.trim();
  if (exporter && exporter !== 'otlp') throw new Error('OTEL_TRACES_EXPORTER must be otlp or none');
  const protocol = env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL?.trim();
  if ((protocol || env.OTEL_EXPORTER_OTLP_PROTOCOL?.trim() || 'http/protobuf') !== 'http/protobuf') {
    const setting = protocol ? 'OTEL_EXPORTER_OTLP_TRACES_PROTOCOL' : 'OTEL_EXPORTER_OTLP_PROTOCOL';
    throw new Error(`${setting} must be http/protobuf`);
  }

  const url = URL.parse(rawUrl);
  if (
    !url ||
    !/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(rawUrl) ||
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    /[?#\\]/.test(rawUrl)
  ) {
    const setting = endpoint ? 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT' : 'OTEL_EXPORTER_OTLP_ENDPOINT';
    throw new Error(`${setting} must be an HTTP(S) URL without userinfo, query or fragment`);
  }
  if (!endpoint) url.pathname = `${url.pathname.replace(/\/$/, '')}/v1/traces`;

  const specificTimeout = env.OTEL_EXPORTER_OTLP_TRACES_TIMEOUT?.trim();
  const timeout = specificTimeout || env.OTEL_EXPORTER_OTLP_TIMEOUT?.trim();
  if (timeout && !/^0*[1-9][0-9]*$/.test(timeout)) {
    const setting = specificTimeout ? 'OTEL_EXPORTER_OTLP_TRACES_TIMEOUT' : 'OTEL_EXPORTER_OTLP_TIMEOUT';
    throw new Error(`${setting} must be a positive integer in milliseconds`);
  }
  return { url: url.href, timeoutMs: timeout ? Math.min(Number(timeout), TRACE_TIMEOUT_CAP_MS) : TRACE_TIMEOUT_CAP_MS };
}
