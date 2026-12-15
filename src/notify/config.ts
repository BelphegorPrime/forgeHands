// SMTP_*, NOTIFY_* and HUMAN_MENTION, validated like the rest of the configuration: a wrong value is an error that names the variable.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { configNumber, decodeBinaryFlag, decodeConfigHttpUrl } from '../config-decoders.ts';
import type { NotifyConfig, NotifyLanguage } from '../types.ts';
import { NOTIFY_KINDS } from '../types.ts';
import { type Decoder, decodeWith } from '../utils/decoder.ts';
import { isAddress, isLoopback } from './smtp.ts';

const HOST = /^[A-Za-z0-9._-]+$|^\[?[0-9A-Fa-f:.]+\]?$/;
const DIGEST_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

// Each check runs on the raw input, so a non-string is refused with the code the operator message is written for, not zod's invalid_type.
const isHost = (value: unknown): value is string => typeof value === 'string' && HOST.test(value);
const isPlainAddress = (value: unknown): value is string => typeof value === 'string' && isAddress(value);
const isDigestTime = (value: unknown): value is string | null =>
  value === null || (typeof value === 'string' && DIGEST_TIME.test(value));

export const decodeSmtpHost: Decoder<string> = decodeWith(
  z.unknown().refine(isHost, { params: { decode: 'invalid_format' } }),
);
export const decodeSmtpSecurity: Decoder<'starttls' | 'tls' | 'none'> = decodeWith(z.enum(['starttls', 'tls', 'none']));
export const decodeAddress: Decoder<string> = decodeWith(
  z.unknown().refine(isPlainAddress, { params: { decode: 'invalid_format' } }),
);
export const decodeDigestTime: Decoder<string | null> = decodeWith(
  z.unknown().refine(isDigestTime, { params: { decode: 'invalid_format' } }),
);
export const decodeNotifyLanguage: Decoder<NotifyLanguage> = decodeWith(z.enum(['en', 'de']));

function flag(value: string | undefined, name: string, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  const decoded = decodeBinaryFlag(value);
  if (!decoded.ok) throw new Error(name + ' must be 0 or 1');
  return decoded.value;
}

export function notifyChannels(notify: Pick<NotifyConfig, 'smtp' | 'webhook'>): string[] {
  return [...(notify.smtp ? ['smtp'] : []), ...(notify.webhook ? ['webhook'] : [])];
}

export function parseNotify(env: NodeJS.ProcessEnv): NotifyConfig {
  const get = (name: string): string => String(env[name] ?? '').trim();
  const humanMention = flag(env.HUMAN_MENTION, 'HUMAN_MENTION', true);

  // SMTP is configured when host, sender and recipient are all there; one of the three or a login alone is a half-configured setup.
  let smtp: NotifyConfig['smtp'] = null;
  const named = ['SMTP_HOST', 'SMTP_FROM', 'SMTP_TO', 'SMTP_USER', 'SMTP_PASSWORD'].filter((name) => get(name));
  if (named.length) {
    const missing = ['SMTP_HOST', 'SMTP_FROM', 'SMTP_TO'].filter((name) => !get(name));
    if (missing.length)
      throw new Error(
        'SMTP is half configured: ' +
          missing.join(', ') +
          (missing.length > 1 ? ' are' : ' is') +
          ' missing (SMTP_HOST, SMTP_FROM and SMTP_TO are needed together)',
      );
    const host = decodeSmtpHost(get('SMTP_HOST'));
    if (!host.ok) throw new Error('SMTP_HOST must be a host name or an address');
    const port = configNumber(1, 65535)(get('SMTP_PORT') === '' ? 587 : get('SMTP_PORT'));
    if (!port.ok) throw new Error('SMTP_PORT must be a valid TCP port');
    const security = decodeSmtpSecurity((get('SMTP_SECURITY') || 'starttls').toLowerCase());
    if (!security.ok) throw new Error('SMTP_SECURITY must be starttls, tls or none');
    const from = decodeAddress(get('SMTP_FROM'));
    if (!from.ok) throw new Error('SMTP_FROM must be a plain address such as forgehands@example.org');
    const to = get('SMTP_TO')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    if (!to.length || to.some((address) => !decodeAddress(address).ok))
      throw new Error('SMTP_TO must be a comma separated list of plain addresses');
    const user = env.SMTP_USER ? String(env.SMTP_USER) : null;
    const password = env.SMTP_PASSWORD ? String(env.SMTP_PASSWORD) : null;
    if ((user === null) !== (password === null))
      throw new Error('SMTP_USER and SMTP_PASSWORD are set together or not at all');
    if (user !== null && /[\u0000-\u001f]/.test(user + password))
      throw new Error('SMTP_USER and SMTP_PASSWORD must not contain control characters');
    if (user !== null && security.value === 'none' && !isLoopback(host.value))
      throw new Error(
        'SMTP_USER needs SMTP_SECURITY=starttls or tls: a password must not travel in clear text (only to localhost it may)',
      );
    const tlsVerify = flag(env.SMTP_TLS_VERIFY, 'SMTP_TLS_VERIFY', true);
    let ca: string | null = null;
    if (get('SMTP_CA_FILE')) {
      try {
        ca = readFileSync(get('SMTP_CA_FILE'), 'utf8');
      } catch {
        throw new Error('SMTP_CA_FILE cannot be read');
      }
      if (!ca.includes('BEGIN CERTIFICATE')) throw new Error('SMTP_CA_FILE must be a PEM file with a certificate');
    }
    smtp = {
      host: host.value,
      port: port.value,
      security: security.value,
      user,
      password,
      from: from.value,
      to,
      tlsVerify,
      ca,
    };
  }

  let webhook: NotifyConfig['webhook'] = null;
  if (get('NOTIFY_WEBHOOK_URL')) {
    const url = decodeConfigHttpUrl(get('NOTIFY_WEBHOOK_URL'));
    if (!url.ok) {
      if (url.issues[0]?.code === 'invalid_format') throw new Error('NOTIFY_WEBHOOK_URL must be a valid URL');
      throw new Error('NOTIFY_WEBHOOK_URL requires http(s) and no embedded credentials');
    }
    const auth = get('NOTIFY_WEBHOOK_AUTH') || null;
    if (auth && /[\u0000-\u001f\u007f]/.test(auth))
      throw new Error('NOTIFY_WEBHOOK_AUTH must not contain control characters');
    webhook = { url: url.value.toString(), auth };
  } else if (get('NOTIFY_WEBHOOK_AUTH')) throw new Error('NOTIFY_WEBHOOK_AUTH needs NOTIFY_WEBHOOK_URL');

  const immediate = [
    ...new Set(
      get('NOTIFY_IMMEDIATE')
        .split(',')
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  const unknown = immediate.find((kind) => !(NOTIFY_KINDS as readonly string[]).includes(kind));
  if (unknown) throw new Error('NOTIFY_IMMEDIATE names ' + unknown + ', the kinds are ' + NOTIFY_KINDS.join(', '));

  const digest = decodeDigestTime(get('NOTIFY_DIGEST') || null);
  if (!digest.ok) throw new Error('NOTIFY_DIGEST must be a time such as 08:00 (HH:MM)');

  const language = decodeNotifyLanguage((get('NOTIFY_LANGUAGE') || 'en').toLowerCase());
  if (!language.ok) throw new Error('NOTIFY_LANGUAGE must be en or de');

  if ((immediate.length || digest.value) && !smtp && !webhook) {
    throw new Error(
      (immediate.length ? 'NOTIFY_IMMEDIATE' : 'NOTIFY_DIGEST') +
        ' needs a channel: set SMTP_HOST, SMTP_FROM and SMTP_TO, or NOTIFY_WEBHOOK_URL',
    );
  }
  return {
    smtp,
    webhook,
    immediate,
    digest: digest.value,
    language: language.value,
    humanMention,
  };
}
