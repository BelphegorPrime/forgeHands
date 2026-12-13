// The shadow evaluation corpus is frozen before any provider run, so these
// tests guard its shape rather than any runtime behaviour.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

type Expected = 'direct' | 'epic' | 'ambiguous';

interface ShadowCase {
  id: string;
  title: string;
  body: string;
  expected: Expected;
  rationale: string;
}

const EXPECTED_VALUES: Expected[] = ['direct', 'epic', 'ambiguous'];
const EXPECTED_COUNTS: Record<Expected, number> = { direct: 7, epic: 7, ambiguous: 4 };

const cases: ShadowCase[] = JSON.parse(
  readFileSync(new URL('../tools/shadow-eval/cases.json', import.meta.url), 'utf8'),
);

test('the frozen corpus contains exactly 18 cases', () => {
  assert.ok(Array.isArray(cases), 'cases.json must be an array');
  assert.equal(cases.length, 18);
});

test('every case id is unique', () => {
  const ids = cases.map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length, `duplicate ids: ${ids.join(', ')}`);
});

test('every case has a nonempty id, title, body and rationale', () => {
  for (const entry of cases) {
    for (const field of ['id', 'title', 'body', 'rationale'] as const) {
      assert.equal(typeof entry[field], 'string', `${entry.id}: ${field} must be a string`);
      assert.ok(entry[field].trim().length > 0, `${entry.id}: ${field} must not be empty`);
    }
  }
});

test('every expected verdict is allowlisted', () => {
  for (const entry of cases) {
    assert.ok(EXPECTED_VALUES.includes(entry.expected), `${entry.id}: unexpected verdict ${String(entry.expected)}`);
  }
});

test('the corpus keeps the frozen 7 direct, 7 epic and 4 ambiguous split', () => {
  const counts: Record<Expected, number> = { direct: 0, epic: 0, ambiguous: 0 };
  for (const entry of cases) {
    counts[entry.expected] += 1;
  }
  assert.deepEqual(counts, EXPECTED_COUNTS);
});

test('every case carries exactly the documented keys', () => {
  const keys = ['body', 'expected', 'id', 'rationale', 'title'];
  for (const entry of cases) {
    assert.deepEqual(Object.keys(entry).sort(), keys, `${entry.id}: unexpected keys`);
  }
});
