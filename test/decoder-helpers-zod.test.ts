import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { decodeAt, decodeWith, shape } from '../src/utils/decoder.ts';

const isBoolean = shape((value): value is boolean => typeof value === 'boolean', 'invalid_type');

test('a nested decoder reports its issues under the full key path with the same code', () => {
  const decode = decodeAt(['gates', 'human'], isBoolean);
  assert.deepEqual(decode({ gates: { human: 'yes' } }), {
    ok: false,
    issues: [{ path: ['gates', 'human'], code: 'invalid_type' }],
  });
});

test('a nested decoder returns the decoded value when the value at the path is valid', () => {
  const decode = decodeAt(['gates', 'human'], isBoolean);
  assert.deepEqual(decode({ gates: { human: true } }), { ok: true, value: true });
});

test('a missing step on the path is reported at the last reachable key, not as the rejected value', () => {
  const decode = decodeAt(['gates', 'human'], isBoolean);
  const result = decode({ gates: 'SECRET-VALUE' });
  assert.deepEqual(result, { ok: false, issues: [{ path: ['gates'], code: 'invalid_type' }] });
  assert.doesNotMatch(JSON.stringify(result), /SECRET-VALUE/);
});

test('a path through an array index keeps the numeric index in the issue path', () => {
  const decode = decodeAt(['items', 1, 'id'], decodeWith(z.string()));
  const result = decode({ items: [{ id: 'a' }, { id: 7 }] });
  assert.deepEqual(result, { ok: false, issues: [{ path: ['items', 1, 'id'], code: 'invalid_type' }] });
});

test('a zod nested under a path keeps zod codes and prefixes its own issue paths', () => {
  const decode = decodeAt(['release', 'plan'], decodeWith(z.object({ tag: z.string(), count: z.number() })));
  const result = decode({ release: { plan: { tag: 'v1.0.0', count: 'x' } } });
  assert.deepEqual(result, { ok: false, issues: [{ path: ['release', 'plan', 'count'], code: 'invalid_type' }] });
});

test('an inherited property is never read as a nested value', () => {
  const decode = decodeAt(
    ['toString'],
    shape((value): value is unknown => typeof value === 'function', 'invalid_type'),
  );
  assert.deepEqual(decode({}), { ok: false, issues: [{ path: ['toString'], code: 'invalid_type' }] });
});
