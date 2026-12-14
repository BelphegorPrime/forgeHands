import { type DryLog, isDry, isWrite } from '../dry.ts';
import { metrics } from '../metrics.ts';
import type { DirectConfig, Fetch } from '../types.ts';

export type OpenHandsApi = (
  method: string,
  path: string,
  body?: unknown,
  repository?: string,
  timeoutMs?: number,
  traceparent?: string,
) => Promise<Response>;

// The one gate for OpenHands calls: the dispatcher and its collaborators go through it, so a dry run can stop a write in one place. A write
// of a dry run is logged and never sent (its body can hold secrets, so the body is not logged), and it gets a stand-in answer. `repository`
// says whose dry run applies; without it any dry run does. Reads are always sent. The collaborators are read on every call, because the
// owner may replace its config or fetch after construction (the dispatcher's did).
export interface OpenHandsDeps {
  config: Pick<DirectConfig, 'apiUrl' | 'apiKey' | 'timeoutMs' | 'dryRun' | 'dryRunRepos'>;
  send: Fetch;
  dry: DryLog;
}

export function createOpenHandsApi(current: () => OpenHandsDeps): OpenHandsApi {
  return async function api(method, path, body, repository, timeoutMs, traceparent): Promise<Response> {
    const { config, send, dry } = current();
    if (timeoutMs === undefined) timeoutMs = config.timeoutMs;
    if (isWrite(method) && isDry(config, repository)) {
      dry.record('OpenHands', method, path);
      return new Response('{}', { status: 200 });
    }
    const headers: Record<string, string> = {
      'X-Session-API-Key': config.apiKey,
      'content-type': 'application/json',
    };
    // The conversation start is the only call that carries the trace of its own start span; no other endpoint or baggage is touched.
    if (traceparent && method === 'POST' && path === '/api/conversations') headers.traceparent = traceparent;
    const response = await send(config.apiUrl + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    }).catch((error) => {
      metrics.apiError('openhands', null);
      throw error;
    });
    if (!response.ok) metrics.apiError('openhands', response.status);
    return response;
  };
}
