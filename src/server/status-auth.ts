import { hasStatusSession, hasToken, statusSessionCookie, type StatusSessions } from './auth.ts';

export type StatusAuthInput = {
  authorization?: string | string[] | undefined;
  cookie?: string | undefined;
  /** The request arrived over TLS on this socket. A header from a client never counts (see statusCookieSecure). */
  tls?: boolean;
};

export type StatusAuthConfig = {
  statusToken?: string | null;
  statusPublic?: boolean;
  /** STATUS_COOKIE_SECURE=1: the operator's TLS proxy in front, so the session cookie is marked Secure. */
  statusCookieSecure?: boolean;
};

export type StatusAuthDecision =
  | { allowed: true; setCookie?: string }
  | { allowed: false; status: 401; headers: Record<string, string>; body: Record<string, string> };

/**
 * Without STATUS_TOKEN the page and the metrics are closed, unless STATUS_PUBLIC=1 opens them on purpose: they show ticket titles, pull
 * requests and costs, and an open default was too easy to leave exposed. A valid token starts a session cookie so the browser keeps working.
 */
export function decideStatusAccess(
  config: StatusAuthConfig,
  input: StatusAuthInput,
  sessions: Pick<StatusSessions, 'generation'>,
  now = Date.now(),
): StatusAuthDecision {
  const jsonHeaders = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
  if (!config.statusToken) {
    if (config.statusPublic) return { allowed: true };
    return {
      allowed: false,
      status: 401,
      headers: jsonHeaders,
      body: {
        error: 'status_closed',
        message:
          'Set STATUS_TOKEN to protect the status page, or STATUS_PUBLIC=1 to open it to everybody who can reach this port.',
      },
    };
  }
  const authorized = hasToken(input.authorization, config.statusToken);
  if (!authorized && !hasStatusSession(input.cookie, config.statusToken, sessions.generation, now)) {
    return {
      allowed: false,
      status: 401,
      headers: { ...jsonHeaders, 'www-authenticate': 'Basic realm="ForgeHands", charset="UTF-8"' },
      body: { error: 'unauthorized' },
    };
  }
  if (!authorized) return { allowed: true };
  // Secure comes from the socket or the operator's setting only: a client header could switch it on or off.
  const secure = input.tls === true || config.statusCookieSecure === true;
  return { allowed: true, setCookie: statusSessionCookie(config.statusToken, sessions.generation, now, secure) };
}
