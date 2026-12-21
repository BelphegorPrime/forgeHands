import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();
export function hasBearerToken(header: string | undefined, token: string): boolean {
  const match = /^Bearer +(\S+)$/i.exec(header ?? '');
  return match !== null && timingSafeEqual(digest(match[1]), digest(token));
}
const STATUS_COOKIE = 'forgehands_status';
const SESSION_MS = 8 * 60 * 60 * 1000;

// Does the Authorization header carry the token? `Bearer <token>`, or HTTP basic auth with the token as password (any user name), so that
// a browser can open the page. Both sides are hashed first, so the comparison takes the same time whatever the length of the guess.
export function hasToken(header: string | string[] | undefined, token: string): boolean {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string') return false;
  let given = '';
  const bearer = /^Bearer +(\S+)$/i.exec(value);
  if (bearer) given = bearer[1];
  else {
    const basic = /^Basic +(\S+)$/i.exec(value);
    if (basic) {
      const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
      given = decoded.slice(decoded.indexOf(':') + 1);
    }
  }
  return timingSafeEqual(digest(given), digest(token)) && given.length > 0;
}

// A status session is signed with the current generation. The generation lives only in memory: a new process starts with a fresh random
// one, and revoke() replaces it, so every session issued before is refused. The token never leaves the HMAC key.
export class StatusSessions {
  #generation: string;
  constructor(fresh: () => string = newGeneration) {
    this.#generation = fresh();
  }
  get generation(): string {
    return this.#generation;
  }
  // Ends every status session at once; the next login gets a session with the new generation.
  revoke(fresh: () => string = newGeneration): string {
    this.#generation = fresh();
    return this.#generation;
  }
}

function newGeneration(): string {
  return randomBytes(16).toString('base64url');
}

function sessionSignature(token: string, expires: string, generation: string): Buffer {
  return createHmac('sha256', token)
    .update(STATUS_COOKIE + ':' + expires + ':' + generation)
    .digest();
}

export function statusSessionCookie(token: string, generation: string, now = Date.now(), secure = false): string {
  const expires = now + SESSION_MS;
  return (
    STATUS_COOKIE +
    '=' +
    expires +
    '.' +
    generation +
    '.' +
    sessionSignature(token, String(expires), generation).toString('base64url') +
    '; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800' +
    (secure ? '; Secure' : '')
  );
}

// A session counts only with the current generation, an unexpired time and a matching HMAC over both.
export function hasStatusSession(
  cookie: string | undefined,
  token: string,
  generation: string,
  now = Date.now(),
): boolean {
  const value = cookie
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(STATUS_COOKIE + '='))
    ?.slice(STATUS_COOKIE.length + 1);
  const match = /^(\d{13})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(value || '');
  if (!match || Number(match[1]) <= now || match[2] !== generation) return false;
  const expected = sessionSignature(token, match[1], match[2]);
  const given = Buffer.from(match[3], 'base64url');
  return given.length === expected.length && timingSafeEqual(given, expected);
}
