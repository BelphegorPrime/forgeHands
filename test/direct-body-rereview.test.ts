import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeEvent } from '../src/webhook/events.ts';
import { isBodyEdit } from '../src/types.ts';

const repo = 'owner/hello';
const sha = 'abcdef0123456789abcdef0123456789abcdef01';
const head = { ref: 'ai/issue-5', sha, repo: { full_name: repo } };
const pull = { number: 12, state: 'open', merged: false, head };
const payload = {
  action: 'edited', changes: { body: { from: 'old body' } },
  repository: { full_name: repo }, pull_request: pull, sender: { login: 'author' },
};
const normalize = (overrides = {}, allowed = new Set([repo])) =>
  normalizeEvent('pull_request', { ...payload, ...overrides }, allowed, [], { branchPushes: true });

test('a body edit on an open agent pull request normalizes with its head and sender', () => {
  const event = normalize();
  assert.equal(event?.type, 'pull_request.body_edited');
  assert.ok(event && isBodyEdit(event));
  assert.equal(event.pull_request, 12);
  assert.equal(event.after, sha);
  assert.equal(event.branch, 'ai/issue-5');
  assert.equal(event.sender.login, 'author');
});

test('a title-only edit does not normalize as a body edit', () => {
  assert.equal(normalize({ changes: { title: { from: 'old title' } } }), null);
});

test('an edit on a non-agent branch is ignored', () => {
  assert.equal(normalize({ pull_request: { ...pull, head: { ...head, ref: 'feature/x' } } }), null);
});

test('a body edit on a fork pull request is ignored', () => {
  assert.equal(normalize({ pull_request: { ...pull, head: { ...head, repo: { full_name: 'fork/hello' } } } }), null);
});

test('opening an agent pull request still normalizes as a branch push', () => {
  assert.equal(normalize({ action: 'opened' })?.type, 'push.branch');
});

test('body edits require an allowed repository, an open unmerged pull request and a valid head SHA', () => {
  assert.equal(normalize({}, new Set()), null);
  assert.equal(normalize({ pull_request: { ...pull, state: 'closed' } }), null);
  assert.equal(normalize({ pull_request: { ...pull, merged: true } }), null);
  assert.equal(normalize({ pull_request: { ...pull, head: { ...head, sha: 'bad' } } }), null);
  assert.equal(normalize({ pull_request: { ...pull, head: { ref: head.ref, sha } } })?.type, 'pull_request.body_edited');
});
