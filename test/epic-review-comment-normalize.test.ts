// @ts-nocheck -- webhook payload fixtures are deliberately loose.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeGiteaEvent } from '#src/forge/gitea/webhook.js';
import { normalizeEvent } from '#src/webhook/events.js';

const repo = 'owner/repo';
const payload = (overrides = {}) => ({
  action: 'created',
  repository: { full_name: repo, clone_url: null, html_url: null, default_branch: 'main' },
  issue: { number: 12, title: 'Issue', body: '', comments: 1, labels: [] },
  comment: { id: '42', body: '/forgehands review-epic', user: { login: 'author' } },
  sender: { login: 'author' },
  ...overrides,
});
const normalize = (data: any, options: any = {}) =>
  normalizeEvent('issue_comment', data, new Set([repo]), ['ai:ready'], options);

test('epic review command is opt-in, exact after trimming, and omits body', () => {
  assert.equal(normalize(payload()), null);
  const event = normalize(payload({ comment: { ...payload().comment, body: '  /forgehands review-epic  ' } }), {
    reviewEpicComments: true,
  });
  assert.equal(event.type, 'issues.commented');
  assert.deepEqual(event.comment, { id: '42', login: 'author', review_epic: true });
  assert.equal(event.sender.login, 'author');
  assert.equal('body' in event.comment, false);
});

test('command requires exact string body, IDs and allowed non-PR issue', () => {
  for (const body of [
    null,
    1,
    'quote /forgehands review-epic',
    '/forgehands review-epic now',
    '/forgehands review-epic\nextra',
    '/Forgehands review-epic',
  ]) {
    assert.equal(normalize(payload({ comment: { ...payload().comment, body } }), { reviewEpicComments: true }), null);
  }
  assert.equal(normalize(payload({ action: 'edited' }), { reviewEpicComments: true }), null);
  assert.equal(normalize(payload({ action: 'deleted' }), { reviewEpicComments: true }), null);
  assert.equal(
    normalize(payload({ issue: { ...payload().issue, pull_request: {} } }), { reviewEpicComments: true }),
    null,
  );
  assert.equal(normalize(payload({ is_pull: true }), { reviewEpicComments: true }), null);
  assert.equal(
    normalize(payload({ comment: { ...payload().comment, id: 'bad' } }), { reviewEpicComments: true }),
    null,
  );
  assert.equal(normalize(payload({ repository: { full_name: 'other/repo' } }), { reviewEpicComments: true }), null);
});

test('command author is comment user only; ordinary comments preserve sender fallback', () => {
  for (const user of [{ login: 'other' }, {}, { login: 1 }, { login: { toString: null } }]) {
    const event = normalize(
      payload({
        comment: { ...payload().comment, body: '/forgehands review-epic', user },
        sender: { login: 'author' },
      }),
      { reviewEpicComments: true },
    );
    const expectedLogin = user.login === 'other' ? 'other' : null;
    assert.equal(event.comment.login, expectedLogin);
    assert.equal(event.sender.login, expectedLogin);
    assert.equal(event.comment.review_epic, true);
  }
  const ordinary = normalize(payload({ comment: { ...payload().comment, body: 'ordinary', user: {} } }), {
    comments: { human: 'author' },
  });
  assert.equal(ordinary.comment.login, 'author');
  const malformedSender = normalize(
    payload({ comment: { ...payload().comment, body: 'ordinary', user: {} }, sender: { login: 123 } }),
    { comments: { human: 'human' } },
  );
  assert.equal(malformedSender, null);
  const malformedCommentAuthor = normalize(
    payload({ comment: { ...payload().comment, body: 'ordinary', user: { login: 123 } }, sender: { login: 'author' } }),
    { comments: { human: 'author' } },
  );
  assert.equal(malformedCommentAuthor, null);
  assert.equal(
    normalize(payload({ comment: { ...payload().comment, body: 'ordinary' } }), { reviewEpicComments: true }),
    null,
  );
});

test('Gitea wrapper normalizes epic review command', () => {
  const event = normalizeGiteaEvent('issue_comment', payload(), new Set([repo]), ['ai:ready'], {
    reviewEpicComments: true,
  });
  assert.deepEqual(event.comment, { id: '42', login: 'author', review_epic: true });
});
