import { readCappedBody } from '../../forge/knowledge.ts';

// Reads one Actions run object or its jobs list with the caller's token. Any answer other than OK is null, so a missing run never
// counts as proof; the body is capped and parsed as strict UTF-8 JSON.
export async function fetchRunObject(send: typeof fetch, url: URL, token: string): Promise<unknown> {
  const response = await send(url, {
    method: 'GET',
    redirect: 'error',
    headers: { authorization: 'token ' + token, accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    return null;
  }
  const body = await readCappedBody(response, 256 * 1024);
  return body ? (JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown) : null;
}
