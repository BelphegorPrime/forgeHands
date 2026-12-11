import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { decodeConfigHttpUrl, decodeJsonConfigObject } from '../src/config-decoders.ts';
import { parseNotify } from '../src/notify/config.ts';

const direct = {
  ALLOWED_REPOS: 'owner/repo',
  OPENHANDS_API_URL: 'https://openhands.example',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  FORGE_WEBHOOK_SECRET: 's'.repeat(24),
  LABEL_ROUTES: '{"ai:ready":{"profile":"22222222-2222-4222-8222-222222222222"}}',
};

test('startup retains distinct JSON syntax and shape diagnostics', () => {
  assert.deepEqual(decodeJsonConfigObject('{'), { ok: false, issues: [{ code: 'invalid_format', path: [] }] });
  assert.deepEqual(decodeJsonConfigObject('[]'), { ok: false, issues: [{ code: 'invalid_type', path: [] }] });
  assert.throws(() => loadConfig({ ...direct, LABEL_ROUTES: '{' }), { message: 'LABEL_ROUTES must be valid JSON' });
  assert.throws(() => loadConfig({ ...direct, LABEL_ROUTES: '[]' }), {
    message: 'LABEL_ROUTES must be a non-empty JSON object',
  });
  assert.throws(() => loadConfig({ ...direct, MERGE_POLICY: '{' }), { message: 'MERGE_POLICY must be valid JSON' });
  assert.throws(() => loadConfig({ ...direct, MERGE_POLICY: '[]' }), { message: 'MERGE_POLICY must be a JSON object' });
});

test('URL consumers retain protocol checks and never include rejected credentials', () => {
  const withCredentials = 'https://user:DO-NOT-LOG@example.org';
  assert.deepEqual(decodeConfigHttpUrl(withCredentials), {
    ok: false,
    issues: [{ code: 'unexpected_value', path: [] }],
  });
  assert.throws(() => loadConfig({ ...direct, OPENHANDS_API_URL: withCredentials }), {
    message: 'OPENHANDS_API_URL requires http(s) and no embedded credentials',
  });
  assert.throws(() => parseNotify({ NOTIFY_WEBHOOK_URL: withCredentials }), {
    message: 'NOTIFY_WEBHOOK_URL requires http(s) and no embedded credentials',
  });
  assert.equal(parseNotify({ NOTIFY_WEBHOOK_URL: 'https://example.org' }).webhook?.url, 'https://example.org/');
});
