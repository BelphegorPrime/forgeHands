import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { env } from './helpers/direct.ts';

// The webhook mode was removed: its settings must stop the start, not be ignored, and the OpenHands API is required.
test('an OPENHANDS_WEBHOOK setting stops the start and names the replacement settings', () => {
  assert.throws(
    () => loadConfig(env({ OPENHANDS_WEBHOOK_URL: 'https://openhands.example.test/v1/events/org/forgehands' })),
    /OPENHANDS_WEBHOOK_URL and OPENHANDS_WEBHOOK_SECRET belong to the webhook mode, which was removed: set OPENHANDS_API_URL/,
  );
  assert.throws(
    () => loadConfig(env({ OPENHANDS_WEBHOOK_SECRET: 'openhands-test-secret-long-enough' })),
    /webhook mode, which was removed/,
  );
});

test('a start without OPENHANDS_API_URL is refused, not run in another mode', () => {
  assert.throws(
    () => loadConfig(env({ OPENHANDS_API_URL: undefined, OPENHANDS_API_KEY: undefined })),
    /OPENHANDS_API_URL is required/,
  );
});
