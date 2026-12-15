import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decodeAddress,
  decodeDigestTime,
  decodeNotifyLanguage,
  decodeSmtpHost,
  decodeSmtpSecurity,
  parseNotify,
} from '#src/notify/config.js';

// A value no decoder or message may echo back; it is written so that it is recognisable in any output.
const MARKER = 'LEAK-MARKER-7f3a';

const smtp = {
  SMTP_HOST: 'smtp.example.org',
  SMTP_FROM: 'forgehands@example.org',
  SMTP_TO: 'ops@example.org',
};

function rejects(decode: (input: unknown) => unknown, input: unknown, code: string): void {
  assert.deepEqual(decode(input), { ok: false, issues: [{ code, path: [] }] });
}

function accepts<T>(decode: (input: unknown) => { ok: boolean; value?: T }, input: unknown, value: T): void {
  assert.deepEqual(decode(input), { ok: true, value });
}

test('SMTP_HOST accepts a host name, an IPv4 address and a bracketed or bare IPv6 address', () => {
  for (const host of ['smtp.example.org', 'mail-1.example.org', 'localhost', '192.0.2.10', '[::1]', '2001:db8::1']) {
    accepts(decodeSmtpHost, host, host);
  }
});

test('SMTP_HOST refuses a value with spaces, a URL or an empty string as invalid_format', () => {
  for (const host of ['smtp example.org', 'https://smtp.example.org', ''])
    rejects(decodeSmtpHost, host, 'invalid_format');
});

test('SMTP_HOST refuses a non-string as invalid_format, not as invalid_type, and echoes nothing', () => {
  const result = decodeSmtpHost({ value: MARKER });
  assert.deepEqual(result, { ok: false, issues: [{ code: 'invalid_format', path: [] }] });
  assert.ok(!JSON.stringify(result).includes(MARKER));
});

test('SMTP_HOST error names the variable and does not echo the rejected value', () => {
  const host = 'bad host ' + MARKER;
  assert.throws(() => parseNotify({ ...smtp, SMTP_HOST: host }), {
    message: 'SMTP_HOST must be a host name or an address',
  });
  try {
    parseNotify({ ...smtp, SMTP_HOST: host });
  } catch (error) {
    assert.ok(!String((error as Error).message).includes(MARKER));
  }
});

test('SMTP_SECURITY accepts starttls, tls and none exactly as written', () => {
  for (const security of ['starttls', 'tls', 'none'] as const) accepts(decodeSmtpSecurity, security, security);
});

test('SMTP_SECURITY refuses other spellings and non-strings as unexpected_value', () => {
  // parseNotify lower-cases the variable first, so the decoder itself is case-sensitive.
  for (const security of ['STARTTLS', 'ssl', '', null, 1]) rejects(decodeSmtpSecurity, security, 'unexpected_value');
});

test('SMTP_SECURITY error names the variable and the accepted values', () => {
  assert.throws(() => parseNotify({ ...smtp, SMTP_SECURITY: 'ssl' + MARKER }), {
    message: 'SMTP_SECURITY must be starttls, tls or none',
  });
  assert.throws(() => parseNotify({ ...smtp, SMTP_SECURITY: 'SSL' }), {
    message: 'SMTP_SECURITY must be starttls, tls or none',
  });
});

test('SMTP_FROM accepts a plain address and refuses display names or two addresses as invalid_format', () => {
  accepts(decodeAddress, 'forgehands@example.org', 'forgehands@example.org');
  accepts(decodeAddress, 'a.b+tag@sub.example.org', 'a.b+tag@sub.example.org');
  for (const address of ['Name <a@example.org>', 'a@b@example.org', 'two words@example.org', 'no-at-sign', ''])
    rejects(decodeAddress, address, 'invalid_format');
});

test('SMTP_FROM refuses a non-string as invalid_format and echoes nothing', () => {
  const result = decodeAddress(['a', MARKER]);
  assert.deepEqual(result, { ok: false, issues: [{ code: 'invalid_format', path: [] }] });
  assert.ok(!JSON.stringify(result).includes(MARKER));
});

test('SMTP_FROM error names the variable and gives an example address', () => {
  assert.throws(() => parseNotify({ ...smtp, SMTP_FROM: 'Name <a@example.org>' }), {
    message: 'SMTP_FROM must be a plain address such as forgehands@example.org',
  });
});

test('SMTP_TO error names the variable when one recipient is not a plain address', () => {
  assert.throws(() => parseNotify({ ...smtp, SMTP_TO: 'ops@example.org, Name <bad@example.org>' }), {
    message: 'SMTP_TO must be a comma separated list of plain addresses',
  });
});

test('NOTIFY_DIGEST accepts null and every HH:MM time from 00:00 to 23:59', () => {
  accepts(decodeDigestTime, null, null);
  for (const time of ['00:00', '08:00', '12:30', '23:59']) accepts(decodeDigestTime, time, time);
});

test('NOTIFY_DIGEST refuses out-of-range, unpadded and missing times as invalid_format', () => {
  for (const time of ['24:00', '8:00', '12:60', '08:0', '0800', '']) rejects(decodeDigestTime, time, 'invalid_format');
  // An absent value is undefined, which is not the null that means "no digest".
  rejects(decodeDigestTime, undefined, 'invalid_format');
});

test('NOTIFY_DIGEST refuses a non-string number as invalid_format', () => {
  rejects(decodeDigestTime, 800, 'invalid_format');
});

test('NOTIFY_DIGEST error names the variable and the expected HH:MM form', () => {
  assert.throws(() => parseNotify({ NOTIFY_DIGEST: '25:00' }), {
    message: 'NOTIFY_DIGEST must be a time such as 08:00 (HH:MM)',
  });
});

test('NOTIFY_LANGUAGE accepts en and de and refuses anything else as unexpected_value', () => {
  accepts(decodeNotifyLanguage, 'en', 'en');
  accepts(decodeNotifyLanguage, 'de', 'de');
  // parseNotify lower-cases the variable first, so the decoder itself is case-sensitive.
  for (const language of ['EN', 'fr', '', null, 3]) rejects(decodeNotifyLanguage, language, 'unexpected_value');
});

test('NOTIFY_LANGUAGE error names the variable and the accepted languages', () => {
  assert.throws(() => parseNotify({ NOTIFY_LANGUAGE: 'fr' + MARKER }), {
    message: 'NOTIFY_LANGUAGE must be en or de',
  });
});

test('no decoder result carries a rejected input value in any issue', () => {
  const cases: [(input: unknown) => unknown, unknown][] = [
    [decodeSmtpHost, MARKER + ' host'],
    [decodeSmtpSecurity, MARKER],
    [decodeAddress, { MARKER }],
    [decodeDigestTime, MARKER],
    [decodeNotifyLanguage, [MARKER]],
  ];
  for (const [decode, input] of cases) {
    assert.ok(!JSON.stringify(decode(input)).includes(MARKER));
  }
});
