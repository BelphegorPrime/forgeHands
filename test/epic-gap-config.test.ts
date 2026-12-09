import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { env } from './helpers/direct.ts';

test('EPIC_GAP_LABELS is empty if unset, blank, or made up of separators', () => {
  for (const value of [undefined, '', ' ', ', , ']) {
    const config = loadConfig(env({ EPIC_GAP_LABELS: value }));
    assert.equal(config.mode, 'direct');
    assert.deepEqual(config.epicGapLabels, []);
    assert.equal(config.epicGapReplan, 2);
  }
});

test('EPIC_GAP_LABELS normalizes case, deduplicates in order, and preserves embedded spaces', () => {
  const config = loadConfig(env({ EPIC_GAP_LABELS: ' Prio:Urgent, In Review,, prio:urgent, PRIO:HIGH ' }));
  assert.equal(config.mode, 'direct');
  assert.deepEqual(config.epicGapLabels, ['prio:urgent', 'in review', 'prio:high']);
});
