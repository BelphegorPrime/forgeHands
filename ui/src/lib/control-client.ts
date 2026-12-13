export const controlSessionKey = 'forgehands.control.v1';
export type ScopeKind = 'global' | 'repository' | 'route';
export type ScopeAction = 'drain' | 'pause' | 'resume';

export interface ControlInput {
  reason: string;
  scope: ScopeKind;
  selector: string;
}

export function scopeBody(input: ControlInput) {
  const reason = input.reason.trim();
  const selector = input.selector.trim();
  if (!reason || (input.scope !== 'global' && !selector)) return null;
  return input.scope === 'global' ? { reason } : { reason, [input.scope]: selector };
}

export function parseTierOverrides(input: string): Record<string, number> | null {
  const rows = new Map<string, number>();
  for (const line of input
    .split(/\r?\n/)
    .map((text) => text.trim())
    .filter(Boolean)) {
    const match = /^([\w.-]{1,80})\s*=\s*([1-9]\d{0,2})$/.exec(line);
    if (!match) return null;
    const [, tier, limit] = match;
    if (
      !tier ||
      !limit ||
      Number(limit) > 100 ||
      rows.has(tier) ||
      ['__proto__', 'constructor', 'prototype'].includes(tier)
    )
      return null;
    rows.set(tier, Number(limit));
  }
  return Object.fromEntries(rows);
}

type Call =
  | { kind: 'verify' }
  | { kind: 'scope'; action: ScopeAction; body: ReturnType<typeof scopeBody> }
  | { kind: 'set' | 'clear'; body: object };

export async function controlRequest(token: string, call: Call, send: typeof fetch = fetch) {
  if (!/^[\x21-\x7e]{16,512}$/.test(token)) return 'unauthorized' as const;
  const path =
    call.kind === 'verify'
      ? '/api/control'
      : call.kind === 'scope'
        ? '/api/control/' + call.action
        : '/api/control/limits';
  const method = call.kind === 'verify' ? 'GET' : call.kind === 'clear' ? 'DELETE' : 'POST';
  try {
    const result = await send(path, {
      method,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      headers: {
        authorization: 'Bearer ' + token,
        accept: 'application/json',
        ...(call.kind === 'verify' ? {} : { 'content-type': 'application/json' }),
      },
      ...(call.kind === 'verify' ? {} : { body: JSON.stringify(call.body) }),
    });
    if (result.status === 401) return 'unauthorized' as const;
    if (result.status === 404) return 'disabled' as const;
    if (result.status === 400) return 'invalid' as const;
    return result.status === 200 ? ('ok' as const) : ('failed' as const);
  } catch {
    return 'failed' as const;
  }
}
