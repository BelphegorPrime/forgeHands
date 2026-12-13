import assert from 'node:assert/strict';
import test from 'node:test';
import { OperatorInbox, oldestUnansweredOperatorQuestion } from '../src/agent/operator-inbox.ts';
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

test('resumes bounded pages, preserves proven questions after errors, and requires positive close evidence', async () => {
  let phase = 'initial';
  const calls: string[] = [];
  let failures = 0;
  let closed = false;
  const one = { number: 1, title: 'Human follow-up', state: 'open', comments: 2, labels: [] };
  const two = { number: 2, title: 'Prerequisite', state: 'open', comments: 0, labels: [{ id: 1, name: 'operator' }] };
  const inbox = new OperatorInbox({
    forge: {
      async listIssues(repo, { page }) {
        calls.push(repo + '/issues/' + page);
        if (phase === 'absent') return [];
        return [one, two, { ...one, number: 3, pull_request: {} }];
      },
      async listIssueCommentPage(repo, number, _limit, page) {
        calls.push(repo + '/comments/' + number + '/' + page);
        if (phase === 'failure' && page === 2) throw Error('private response body');
        return page === 1
          ? { comments: [comment('openhands', first, 'Operator question:', 1)], hasMore: true }
          : { comments: [comment(phase === 'answered' ? 'marcel' : 'other', next, 'Reply', 2)], hasMore: false };
      },
      async getIssue(repo, issue) {
        calls.push(repo + '/issue/' + issue);
        return { number: issue, state: closed ? 'closed' : 'open' };
      },
    },
    allowedRepos: ['Owner/Repo', 'owner/repo'],
    humanLogin: 'marcel',
    operatorLabel: 'operator',
    now: () => 55,
    logReadFailure: () => {
      failures++;
    },
  });
  const tick = (budget = 1) => inbox.refresh(['openhands'], budget);
  await tick();
  await tick();
  assert.equal(inbox.snapshot().length, 0);
  await tick();
  assert.deepEqual(calls, ['owner/repo/issues/1', 'owner/repo/comments/1/1', 'owner/repo/comments/1/2']);
  await tick(8);
  assert.deepEqual(
    inbox.snapshot().map(({ issue, since }) => [issue, since]),
    [
      [2, 55],
      [1, Date.parse(first)],
    ],
  );
  phase = 'failure';
  await tick(8);
  assert.equal(failures, 1);
  assert.equal(inbox.snapshot().length, 2);
  phase = 'answered';
  await tick(8);
  assert.deepEqual(
    inbox.snapshot().map(({ issue }) => issue),
    [2],
  );
  phase = 'absent';
  await tick(8);
  assert.equal(inbox.snapshot().length, 1);
  closed = true;
  await tick(8);
  assert.equal(inbox.snapshot().length, 0);
});

test('missing verified identity does not read comment histories or block prerequisite discovery', async () => {
  const inbox = new OperatorInbox({
    forge: {
      async listIssues() {
        return [
          {
            number: 1,
            state: 'open',
            title: 'Prerequisite',
            comments: 1,
            created_at: first,
            labels: [{ id: 1, name: 'operator' }],
          },
        ];
      },
      async listIssueCommentPage() {
        assert.fail('must not fetch comments without verified identity');
      },
      async getIssue() {
        assert.fail('should not need a fallback read');
      },
    },
    allowedRepos: ['owner/repo'],
    operatorLabel: 'operator',
    humanLogin: 'marcel',
    now: () => 55,
  });
  await inbox.refresh(undefined);
  assert.deepEqual(
    inbox.snapshot().map(({ reason, since }) => [reason, since]),
    [['operator_prerequisite', Date.parse(first)]],
  );
});
