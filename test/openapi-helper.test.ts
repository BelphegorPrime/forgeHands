import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseOpenapi } from './helpers/openapi.ts';

test('parseOpenapi parses a small document', () => {
  const text = `openapi: 3.2.0
paths:
  /health: {}
`;
  assert.deepEqual(parseOpenapi(text), {
    openapi: '3.2.0',
    paths: { '/health': {} },
  });
});

test('parseOpenapi rejects broken yaml', () => {
  assert.throws(() => parseOpenapi('a: [1, 2'));
});
