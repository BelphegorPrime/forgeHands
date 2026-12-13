import { hasStatusSession, hasToken, statusSessionCookie } from './auth.ts';

export type StatusAuthInput = {
  authorization?: string | string[] | undefined;
  cookie?: string | undefined;
  forwardedProto?: string | string[] | undefined;
};

export type StatusAuthConfig = { statusToken?: string | null; statusPublic?: boolean };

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
  if (!authorized && !hasStatusSession(input.cookie, config.statusToken, now)) {
    return {
      allowed: false,
      status: 401,
      headers: { ...jsonHeaders, 'www-authenticate': 'Basic realm="ForgeHands", charset="UTF-8"' },
      body: { error: 'unauthorized' },
    };
  }
  if (!authorized) return { allowed: true };
  const secure =
    String(input.forwardedProto || '')
      .split(',')[0]
      .trim()
      .toLowerCase() === 'https';
  return { allowed: true, setCookie: statusSessionCookie(config.statusToken, now, secure) };
}
