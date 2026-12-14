import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { parseScheduleTimezone } from '../src/runtime/config/schedule.ts';
import { parseNotify } from '../src/notify/config.ts';

const direct = {
  ALLOWED_REPOS: 'owner/repo',
  OPENHANDS_API_URL: 'https://openhands.example',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  FORGE_WEBHOOK_SECRET: 's'.repeat(24),
  LABEL_ROUTES: '{"ai:ready":{"profile":"22222222-2222-4222-8222-222222222222"}}',
};

test('TZ is UTC when unset and an IANA zone when set', () => {
  assert.equal(parseScheduleTimezone({}), 'UTC');
  assert.equal(parseScheduleTimezone({ TZ: '  ' }), 'UTC');
  assert.equal(parseScheduleTimezone({ TZ: 'Europe/Berlin' }), 'Europe/Berlin');
  assert.equal(loadConfig({ ...direct, TZ: 'Europe/Berlin' }).timezone, 'Europe/Berlin');
});

test('TZ refuses anything Intl cannot evaluate, with a message that names the variable', () => {
  assert.throws(() => parseScheduleTimezone({ TZ: 'Mars/Olympus' }), {
    message: 'TZ must be an IANA time zone such as Europe/Berlin',
  });
  assert.throws(() => loadConfig({ ...direct, TZ: 'Mars/Olympus' }), {
    message: 'TZ must be an IANA time zone such as Europe/Berlin',
  });
});

test('the digest follows TZ, and NOTIFY_TIMEZONE is refused as removed', () => {
  assert.equal(parseNotify({ TZ: 'Europe/Berlin' }).digest, null);
  assert.equal(loadConfig({ ...direct, TZ: 'Europe/Berlin' }).timezone, 'Europe/Berlin');
  assert.throws(() => loadConfig({ ...direct, NOTIFY_TIMEZONE: 'Europe/Berlin' }), {
    message:
      'NOTIFY_TIMEZONE was removed in 1.0.0: set TZ instead: it is the time zone of the digest and of every other schedule (see docs/UPGRADING.md)',
  });
});
