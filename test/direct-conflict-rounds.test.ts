// @ts-nocheck
// The conflict round limit CONFLICT_ROUNDS: config, default and validation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';
import { env } from './helpers/direct.ts';

test('CONFLICT_ROUNDS defaults to 2 conflict rounds per issue', () => {
  assert.equal(loadConfig(env({})).conflictRounds, 2);
});

test('CONFLICT_ROUNDS=5 gives 5 conflict rounds per issue', () => {
  assert.equal(loadConfig(env({ CONFLICT_ROUNDS: '5' })).conflictRounds, 5);
});

test('CONFLICT_ROUNDS of 0, 101 or text is rejected', () => {
  for (const value of ['0', '101', 'abc']) {
    assert.throws(() => loadConfig(env({ CONFLICT_ROUNDS: value })), /CONFLICT_ROUNDS must be an integer between 1 and 100/);
  }
});
