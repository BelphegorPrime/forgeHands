import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseEpicReviewResult } from '../src/agent/epic-review-result.ts';

const STARTED_AT = Date.parse('2030-01-01T00:00:00Z');
const AT = '2030-01-01T00:00:01';
const EXPECTED = { epic: 7, head: 'abc123', startedAt: STARTED_AT };

const content = (text: string) => [{ type: 'text', text }];

const block = (json: string) => `FORGEHANDS-EPIC-RESULT v1\n${json}\nEND-FORGEHANDS-EPIC-RESULT`;

const agent = (text: string, timestamp = AT) => ({
  kind: 'MessageEvent',
  source: 'agent',
  timestamp,
  llm_message: { role: 'assistant', content: content(text) },
});

const user = (text: string, timestamp = AT) => ({
  kind: 'MessageEvent',
  source: 'user',
  timestamp,
  llm_message: { role: 'user', content: content(text) },
});

const observation = (text: string, timestamp = AT) => ({
  kind: 'ObservationEvent',
  source: 'environment',
  timestamp,
  observation: { content: content(text) },
});

const payload = (fields: Record<string, unknown>) => JSON.stringify(fields);

const valid = (overrides: Record<string, unknown> = {}) =>
  payload({ epic: 7, head: 'abc123', verdict: 'met', notes: 'ok', ...overrides });

const rejected = (events: unknown, expected: typeof EXPECTED & { maxBytes?: number } = EXPECTED) => {
  const parsed = parseEpicReviewResult(events, expected);
  assert.equal(parsed.ok, false, `expected rejection, got ${JSON.stringify(parsed)}`);
  return parsed;
};

test('accepts a met result', () => {
  const parsed = parseEpicReviewResult([agent(block(valid()))], EXPECTED);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.verdict, 'met');
  assert.equal(parsed.notes, 'ok');
});

test('accepts a not_met result', () => {
  const parsed = parseEpicReviewResult([agent(block(valid({ verdict: 'not_met' })))], EXPECTED);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.verdict, 'not_met');
});

test('accepts an empty head', () => {
  const parsed = parseEpicReviewResult([agent(block(valid({ head: '' })))], EXPECTED);
  assert.equal(parsed.ok, true);
});

test('returns a newline in the notes unchanged', () => {
  const notes = 'line one\nline two';
  const parsed = parseEpicReviewResult([agent(block(valid({ notes })))], EXPECTED);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.notes, notes);
});

test('accepts notes of exactly 2000 characters', () => {
  const notes = 'x'.repeat(2_000);
  const parsed = parseEpicReviewResult([agent(block(valid({ notes })))], EXPECTED);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.notes.length, 2_000);
});

test('uses the last agent message when an earlier one has no block', () => {
  const events = [agent('still investigating'), agent(block(valid()))];
  const parsed = parseEpicReviewResult(events, EXPECTED);
  assert.equal(parsed.ok, true);
});

test('ignores user and observation events after the agent message', () => {
  const events = [agent(block(valid())), user('a later remark'), observation('a later tool output')];
  const parsed = parseEpicReviewResult(events, EXPECTED);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.verdict, 'met');
});

test('rejects events that are not an array', () => {
  rejected('not an array');
  rejected({ kind: 'MessageEvent' });
});

test('rejects when there is no agent message', () => {
  rejected([user('hello')]);
});

test('rejects an agent message older than startedAt', () => {
  rejected([agent(block(valid()), '2029-12-31T23:59:59')]);
});

test('rejects text over the default maxBytes', () => {
  const parsed = parseEpicReviewResult([agent('x'.repeat(16_001))], EXPECTED);
  assert.equal(parsed.ok, false);
  if (!parsed.ok) assert.equal(parsed.reason, 'too_large');
});

test('rejects text over a custom maxBytes', () => {
  const parsed = parseEpicReviewResult([agent(block(valid()))], { ...EXPECTED, maxBytes: 10 });
  assert.equal(parsed.ok, false);
  if (!parsed.ok) assert.equal(parsed.reason, 'too_large');
});

test('checks the size before parsing JSON', () => {
  const oversizedGarbage = block(`{not json ${'x'.repeat(20_000)}`);
  const parsed = parseEpicReviewResult([agent(oversizedGarbage)], EXPECTED);
  assert.equal(parsed.ok, false);
  if (!parsed.ok) assert.equal(parsed.reason, 'too_large');
});

test('rejects text before the block', () => {
  rejected([agent(`intro line\n${block(valid())}`)]);
});

test('rejects text after the block', () => {
  rejected([agent(`${block(valid())}\ntrailing line`)]);
});

test('rejects two blocks in the last message', () => {
  rejected([agent(`${block(valid())}\n${block(valid())}`)]);
});

test('rejects when an earlier agent message holds a block', () => {
  rejected([agent(block(valid())), agent(block(valid()))]);
});

test('rejects malformed JSON', () => {
  rejected([agent(block('{not json'))]);
});

test('rejects a JSON array', () => {
  rejected([agent(block('[1,2,3]'))]);
});

test('rejects an extra key', () => {
  rejected([agent(block(valid({ extra: 'surprise' })))]);
});

test('rejects a missing key', () => {
  rejected([agent(block(payload({ epic: 7, head: 'abc123', verdict: 'met' })))]);
});

test('rejects a maybe verdict', () => {
  rejected([agent(block(valid({ verdict: 'maybe' })))]);
});

test('rejects a wrong epic number', () => {
  rejected([agent(block(valid({ epic: 8 })))]);
});

test('rejects a wrong non-empty head', () => {
  rejected([agent(block(valid({ head: 'def456' })))]);
});

test('rejects notes of 2001 characters instead of truncating them', () => {
  const notes = 'x'.repeat(2_001);
  const parsed = parseEpicReviewResult([agent(block(valid({ notes })))], EXPECTED);
  assert.equal(parsed.ok, false);
  if (!parsed.ok) assert.equal(parsed.reason, 'notes_too_long');
});

test('rejects notes with a NUL, a tab or an escape character', () => {
  rejected([agent(block(valid({ notes: 'a\u0000b' })))]);
  rejected([agent(block(valid({ notes: 'a\tb' })))]);
  rejected([agent(block(valid({ notes: 'a\u001bb' })))]);
});

test('rejects notes that are not a string', () => {
  rejected([agent(block(valid({ notes: 5 })))]);
  rejected([agent(block(valid({ notes: null })))]);
});

test('rejects a message with no llm_message', () => {
  rejected([{ kind: 'MessageEvent', source: 'agent', timestamp: AT }]);
});

test('rejects a block only in a user message', () => {
  rejected([user(`Here is the epic body.\n\n${block(valid())}`)]);
});

test('rejects a block only in an observation event', () => {
  rejected([observation(block(valid()))]);
});

test('rejects a block for another epic number', () => {
  rejected([agent(block(valid({ epic: 99 })))]);
});

test('rejects a block for another head', () => {
  rejected([agent(block(valid({ head: 'deadbeef' })))]);
});

test('rejects a user block after a final agent message without one', () => {
  rejected([agent('no result block here'), user(block(valid()))]);
});

test('never throws on odd input', () => {
  const circular: Record<string, unknown> = { kind: 'MessageEvent', source: 'agent', timestamp: AT };
  circular.llm_message = circular;

  for (const input of [null, undefined, 42, [null], [circular]]) {
    assert.doesNotThrow(() => parseEpicReviewResult(input, EXPECTED));
    assert.equal(parseEpicReviewResult(input, EXPECTED).ok, false);
  }
});
