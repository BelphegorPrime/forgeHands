import assert from 'node:assert/strict';
import test from 'node:test';
import { oldestUnansweredOperatorQuestion } from '../src/agent/operator-inbox.ts';
import type { Comment } from '../src/types/forge.ts';

const first = '2026-12-01T10:00:00Z';
const next = '2026-12-01T11:00:00Z';
const last = '2026-12-01T12:00:00Z';

function comment(login: string | undefined, at: string, body: string, id?: number): Comment {
  return { user: { login }, created_at: at, body, id };
}

function oldest(...comments: Comment[]): number | undefined {
  return oldestUnansweredOperatorQuestion(comments, ' Marcel ', [' OpenHands ', 'forge-bot', 'marcel']);
}

test('operator inbox trusts only verified agent logins and an exact standalone marker', () => {
  for (const body of [
    'operator question:',
    'Operator question: please reply',
    '> Operator question:',
    '    Operator question:',
    '\tOperator question:',
    '    `Operator question:`',
    '```markdown\nOperator question:\n```',
    '~~~~\nOperator question:\n~~~\nOperator question:',
    '````\n```\nOperator question:\n````',
  ]) {
    assert.equal(oldest(comment('openhands', first, body)), undefined, body);
  }
  assert.equal(oldest(comment('opens-hands', first, 'Operator question:')), undefined);
  assert.equal(oldest(comment(undefined, first, 'Operator question:')), undefined);
  assert.equal(oldest(comment('marcel', first, 'Operator question:')), undefined);
  assert.equal(oldest(comment('OPENHANDS', first, 'Lead in\r\nOperator question:\r\nQuestion')), Date.parse(first));
  assert.equal(oldest(comment('forge-bot', first, '~~~\nexample\n~~~\nOperator question:')), Date.parse(first));
});

test('operator inbox keeps the oldest unresolved question and a later one reopens the issue', () => {
  const a = comment('openhands', first, 'Operator question:', 10);
  const b = comment('forge-bot', next, 'Operator question:', 12);
  const outsider = comment('other', last, 'Not an operator reply', 15);
  assert.equal(oldest(b, outsider, a), Date.parse(first));
  const reply = comment('marcel', next, 'Handled', 13);
  assert.equal(oldest(b, reply, a), undefined);
  assert.equal(oldest(comment('openhands', last, 'Operator question:', 14), b, reply, a), Date.parse(last));
});

test('numeric IDs break equal timestamps only when a later reply is provable', () => {
  const q = comment('openhands', first, 'Operator question:', 5);
  assert.equal(oldest(comment('marcel', first, 'Reply', 4), q), Date.parse(first));
  assert.equal(oldest(q, comment('marcel', first, 'Reply', 5)), Date.parse(first));
  assert.equal(oldest(comment('marcel', first, 'Reply'), q), Date.parse(first));
  assert.equal(oldest(comment('marcel', first, 'Reply', 6), q), undefined);
  assert.equal(oldest(comment('marcel', first, 'Unknown'), comment('marcel', first, 'Reply', 6), q), undefined);
  assert.equal(oldest(comment('marcel', first, 'Reply', 6), { ...q, id: undefined }), Date.parse(first));
});

test('no configured human or known agent cannot assert a question; invalid times are ignored', () => {
  const q = comment('openhands', first, 'Operator question:');
  assert.equal(oldestUnansweredOperatorQuestion([q], undefined, ['openhands']), undefined);
  assert.equal(oldestUnansweredOperatorQuestion([q], 'marcel', []), undefined);
  assert.equal(oldest(comment('openhands', 'not-a-date', 'Operator question:')), undefined);
  assert.equal(oldest(q, comment('marcel', 'not-a-date', 'Reply')), Date.parse(first));
});
