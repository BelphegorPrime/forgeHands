import type { Fetch, FetchInit } from '../types.ts';

// The one HTTP client of ForgeHands: every call to a forge, OpenHands, a notification webhook or an AI endpoint goes through it. Each attempt
// has its own timeout, so a stalled server cannot hold a tick, and a failed attempt is retried a few times with a growing delay.
export interface RetryPolicy {
  /** Extra attempts after the first one. */
  retries: number;
  /** Delay before the first retry; each further retry doubles it. */
  baseDelayMs: number;
  /** Largest delay, also for a Retry-After header. A longer wait is not taken: the failed answer is returned as it is. */
  maxDelayMs: number;
}

// The defaults of the application's client. A call that needs another timeout gives its own `timeoutMs`.
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_RETRY: RetryPolicy = { retries: 2, baseDelayMs: 500, maxDelayMs: 10_000 };

export interface ResilientFetchOptions {
  /** Timeout of one attempt, used when the call does not give its own `timeoutMs`. */
  timeoutMs: number;
  retry: RetryPolicy;
  /** Logs one retry by method and status. Never the URL: a path or query may hold a token. */
  log?: (message: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

// RFC 9110: these methods may be sent again without a second effect. A POST is not among them: a second POST can create a comment, an issue or
// a conversation twice, and a network error does not say whether the server acted.
const IDEMPOTENT = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);
// Answers that say the server could not serve the request now, for a method that may be sent again.
const TRANSIENT = new Set([500, 502, 503, 504]);

// 429 says the request was turned away before it was acted on, so it is safe to send again for any method.
function shouldRetry(status: number, idempotent: boolean): boolean {
  return status === 429 || (idempotent && TRANSIENT.has(status));
}

// Retry-After is either a number of seconds or an HTTP date (RFC 9110 10.2.3). Anything else counts as no header.
export function retryAfterMs(value: string | null, now: number): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

// Equal jitter: half the exponential delay is kept, so retries of several calls do not arrive together.
export function backoffMs(attempt: number, policy: RetryPolicy, random: () => number): number {
  const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt);
  return exponential / 2 + (random() * exponential) / 2;
}

// A wait that ends early when the caller aborts, so a stopped tick does not sit in a retry delay.
export function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Wraps a fetch with a timeout per attempt and the retry rules above. The request body must be a string or absent, so that it can be sent
// again; a stream is sent once. The caller's own abort is never retried.
export function resilientFetch(send: Fetch, options: ResilientFetchOptions): Fetch {
  const sleep = options.sleep ?? sleepFor;
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const { retry } = options;
  return async function resilient(input, init: FetchInit = {}) {
    const { timeoutMs = options.timeoutMs, signal: givenSignal, ...rest } = init;
    const caller = givenSignal ?? undefined;
    const method = (rest.method ?? 'GET').toUpperCase();
    const idempotent = IDEMPOTENT.has(method);
    const replayable = rest.body === undefined || typeof rest.body === 'string';
    for (let attempt = 0; ; attempt++) {
      const deadline = AbortSignal.timeout(timeoutMs);
      const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
      const canRetry = replayable && attempt < retry.retries;
      let response: Response;
      try {
        response = await send(input, { ...rest, signal });
      } catch (error) {
        if (caller?.aborted || !idempotent || !canRetry) throw error;
        options.log?.(method + ' failed (' + errorName(error) + '), retry ' + (attempt + 1) + ' of ' + retry.retries);
        await sleep(backoffMs(attempt, retry, random), caller);
        continue;
      }
      if (!canRetry || !shouldRetry(response.status, idempotent)) return response;
      const delay = retryAfterMs(response.headers.get('retry-after'), now()) ?? backoffMs(attempt, retry, random);
      // A server that asks for a longer wait than the policy allows gets its answer back: the caller decides what a failure means.
      if (delay > retry.maxDelayMs) return response;
      options.log?.(method + ' answered HTTP ' + response.status + ', retry ' + (attempt + 1) + ' of ' + retry.retries);
      await response.body?.cancel().catch(() => {});
      await sleep(delay, caller);
    }
  };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'error';
}
