import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { parseLogging } from '../src/runtime/config/logging.ts';

const direct = {
  ALLOWED_REPOS: 'owner/repo',
  OPENHANDS_API_URL: 'https://openhands.example',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  FORGE_WEBHOOK_SECRET: 's'.repeat(24),
  LABEL_ROUTES: '{"ai:ready":{"profile":"22222222-2222-4222-8222-222222222222"}}',
};

test('LOG_LEVEL defaults to info and stdout stays the output when LOG_FILE is unset', () => {
  assert.deepEqual(parseLogging({}), { level: 'info', file: null });
  assert.deepEqual(loadConfig(direct).log, { level: 'info', file: null });
});

test('LOG_LEVEL accepts the four levels, case-insensitively, and refuses anything else', () => {
  assert.equal(parseLogging({ LOG_LEVEL: ' DEBUG ' }).level, 'debug');
  assert.equal(parseLogging({ LOG_LEVEL: 'warn' }).level, 'warn');
  assert.throws(() => parseLogging({ LOG_LEVEL: 'verbose' }), {
    message: 'LOG_LEVEL must be debug, info, warn or error, not verbose',
  });
  assert.throws(() => loadConfig({ ...direct, LOG_LEVEL: 'trace' }), {
    message: 'LOG_LEVEL must be debug, info, warn or error, not trace',
  });
});

test('LOG_FILE must be an absolute path, so a restart writes to the place the operator named', () => {
  assert.deepEqual(
    parseLogging({ LOG_FILE: '/var/log/forgehands/forgehands.log' }).file,
    '/var/log/forgehands/forgehands.log',
  );
  assert.throws(() => parseLogging({ LOG_FILE: 'logs/forgehands.log' }), {
    message: 'LOG_FILE must be an absolute path',
  });
});
