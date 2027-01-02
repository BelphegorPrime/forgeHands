import { type DryLog, isDry, isWrite } from '../dry.ts';
import { metrics } from '../metrics.ts';
import type { DirectConfig, Fetch, Json } from '../types.ts';
import type { ConversationSnapshot, ExecutionBackend, ExecutionOutcome } from './execution-backend.ts';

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
      timeoutMs,
      redirect: 'error',
    }).catch((error) => {
      metrics.apiError('openhands', null);
      throw error;
    });
    if (!response.ok) metrics.apiError('openhands', response.status);
    return response;
  };
}

// The OpenHands side of the execution port. It builds the paths and bodies that the gate has always sent, byte for byte; a caller of the port
// names a conversation and never a path. A 404 is 'missing' and any other refusal is 'rejected', each with its HTTP status.
function conversationPath(conversation: string): string {
  return '/api/conversations/' + encodeURIComponent(conversation);
}

function refused<T>(response: Response): ExecutionOutcome<T> {
  return { ok: false, failure: response.status === 404 ? 'missing' : 'rejected', httpStatus: response.status };
}

export function createOpenHandsBackend(api: OpenHandsApi): ExecutionBackend {
  return {
    async start(body, repository, traceparent) {
      const response = await api('POST', '/api/conversations', body, repository, undefined, traceparent);
      // A start is never 'missing': a 404 on the collection is a refusal like any other.
      if (!response.ok) return { ok: false, failure: 'rejected', httpStatus: response.status };
      const data = (await response.json()) as Json;
      const id = data?.id;
      if (typeof id !== 'string' || id === '') return { ok: false, failure: 'malformed', httpStatus: response.status };
      return { ok: true, value: { id } };
    },
    async read(conversation) {
      const response = await api('GET', conversationPath(conversation));
      if (!response.ok) return refused<ConversationSnapshot>(response);
      const data = (await response.json()) as Json;
      return { ok: true, value: { status: data.execution_status || data.status, tags: data.tags } };
    },
    async sendMessage(conversation, text, repository, timeoutMs) {
      const response = await api(
        'POST',
        conversationPath(conversation) + '/events',
        { role: 'user', content: [{ type: 'text', text }], run: false },
        repository,
        timeoutMs,
      );
      return response.ok ? { ok: true, value: undefined } : refused(response);
    },
    async searchEvents(conversation, search, repository) {
      const path =
        conversationPath(conversation) + '/events/search?limit=' + search.limit + '&sort_order=' + search.order;
      const response = await api('GET', path, undefined, repository);
      return response.ok ? { ok: true, value: (await response.json()) as Json } : refused(response);
    },
    async countActions(conversation, repository) {
      const response = await api(
        'GET',
        conversationPath(conversation) + '/events/count?kind=ActionEvent',
        undefined,
        repository,
      );
      return response.ok ? { ok: true, value: (await response.json()) as Json } : refused(response);
    },
    async setTags(conversation, tags, repository) {
      const response = await api('PATCH', conversationPath(conversation), { tags }, repository);
      return response.ok ? { ok: true, value: undefined } : refused(response);
    },
    async delete(conversation, repository) {
      const response = await api('DELETE', conversationPath(conversation), undefined, repository);
      return response.ok ? { ok: true, value: undefined } : refused(response);
    },
  };
}
