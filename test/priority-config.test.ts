import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { loadConfig } from '../src/config.ts';
import { env } from './helpers/direct.ts';

test('PRIORITY_LABELS defaults to none', () => {
  assert.equal(loadConfig(env({})).priorityLabels.size, 0);
});
test('PRIORITY_LABELS is read case-insensitively', () => {
  assert.equal(loadConfig(env({ PRIORITY_LABELS: '{"PRIO:Urgent":100}' })).priorityLabels.get('prio:urgent'), 100);
});
test('PRIORITY_LABELS is validated', () => {
  const invalid = [
    'not json',
    '[1]',
    '{"x":1.5}',
    '{"x":5000}',
    '{"":1}',
    JSON.stringify(Object.fromEntries(Array.from({ length: 51 }, (_, i) => ['x' + i, i]))),
  ];
  for (const value of invalid) assert.throws(() => loadConfig(env({ PRIORITY_LABELS: value })), /PRIORITY_LABELS/);
});
test('PRIORITY_AGING_HOURS defaults to 24 and is validated', () => {
  assert.equal(loadConfig(env({})).priorityAgingHours, 24);
  for (const value of ['0', 'abc', '9000'])
    assert.throws(() => loadConfig(env({ PRIORITY_AGING_HOURS: value })), /PRIORITY_AGING_HOURS/);
});
test('PRIORITY_INHERIT is 0 or 1', () => {
  assert.equal(loadConfig(env({ PRIORITY_INHERIT: '0' })).priorityInherit, false);
  assert.equal(loadConfig(env({ PRIORITY_INHERIT: '1' })).priorityInherit, true);
  assert.throws(() => loadConfig(env({ PRIORITY_INHERIT: 'true' })), /PRIORITY_INHERIT/);
});
