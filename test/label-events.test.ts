// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitlabForge } from '../src/forge/gitlab/index.ts';
import { ForgejoForge } from '../src/forge/forgejo/index.ts';
import { LABEL_EVENT_MAX_PAGES } from '../src/forge/label-events.ts';

const repo = 'owner/hello';
const at = '2026-12-06T07:45:19-08:00';
const atMs = Date.parse(at);

// A transport that answers each GET by a function of its path, and records what it was asked.
function paths(answer) {
  const calls = [];
  const call = async (repository, method, path) => {
    calls.push(path);
    return answer(path);
  };
  return { calls, call };
}

const timelineLabel = (id, body, name = 'ai:blocked', user = 'forgehands') => ({
  id,
  type: 'label',
  body,
  created_at: at,
  label: { name },
  user: user === null ? null : { login: user },
});
const timelineComment = (id) => ({ id, type: 'comment', body: 'hello', created_at: at, user: { login: 'x' } });

test('Forgejo label events read every timeline page, oldest first, with adds and removes and skip other kinds', async () => {
  const first = Array.from({ length: 49 }, (_, i) => timelineComment(i + 1));
  first.push(null);
  const second = [timelineLabel(60, '1'), timelineLabel(61, '', 'ai:ready', null), timelineComment(62)];
  const { calls, call } = paths((path) => (path.endsWith('page=1') ? first : second));
  const events = await new ForgejoForge(call).labelEvents(repo, 9);
  assert.deepEqual(events, [
    { id: 60, action: 'add', label: 'ai:blocked', actor: 'forgehands', at: atMs },
    { id: 61, action: 'remove', label: 'ai:ready', actor: null, at: atMs },
  ]);
  assert.deepEqual(calls, ['/issues/9/timeline?limit=50&page=1', '/issues/9/timeline?limit=50&page=2']);
});

test('Forgejo label events are null when a label entry is malformed, so nothing is decided from it', async () => {
  for (const bad of [
    timelineLabel(1, 'yes'),
    { ...timelineLabel(2, '1'), created_at: 'not a time' },
    { ...timelineLabel(3, '1'), label: undefined },
    { ...timelineLabel(4, '1'), user: { login: 7 } },
  ]) {
    const { call } = paths(() => [bad]);
    assert.equal(await new ForgejoForge(call).labelEvents(repo, 9), null, JSON.stringify(bad).slice(0, 80));
  }
});

test('Forgejo label events are null when the history fills every page, so a partial history is never read', async () => {
  const full = Array.from({ length: 50 }, (_, i) => timelineComment(i + 1));
  const { calls, call } = paths(() => full);
  assert.equal(await new ForgejoForge(call).labelEvents(repo, 9), null);
  assert.equal(calls.length, LABEL_EVENT_MAX_PAGES);
});

test('Forgejo label events are null when the answer is not a list', async () => {
  const { call } = paths(() => ({ message: 'not found' }));
  assert.equal(await new ForgejoForge(call).labelEvents(repo, 9), null);
});

test('GitLab label events map add and remove for an issue and for a merge request, with user and time', async () => {
  const issueEvents = [
    { id: 5, action: 'add', label: { name: 'ai:blocked' }, user: { username: 'forgehands' }, created_at: at },
    { id: 6, action: 'remove', label: { name: 'ai:blocked' }, user: null, created_at: at },
  ];
  const mrEvents = [
    { id: 9, action: 'add', label: { name: 'ai:ready' }, user: { username: 'marcel' }, created_at: at },
  ];
  const { calls, call } = paths((path) =>
    path.includes('/issues/4/') ? issueEvents : path.includes('/merge_requests/4/') ? mrEvents : [],
  );
  const forge = new GitlabForge(call);
  assert.deepEqual(await forge.labelEvents(repo, 4, 'issue'), [
    { id: 5, action: 'add', label: 'ai:blocked', actor: 'forgehands', at: atMs },
    { id: 6, action: 'remove', label: 'ai:blocked', actor: null, at: atMs },
  ]);
  assert.deepEqual(await forge.labelEvents(repo, 4, 'pull'), [
    { id: 9, action: 'add', label: 'ai:ready', actor: 'marcel', at: atMs },
  ]);
  assert.ok(calls.every((path) => path.includes('/resource_label_events?per_page=100&page=')));
});

test('GitLab label events are null when an entry has no label or an unknown action', async () => {
  for (const bad of [
    { id: 1, action: 'add', label: null, user: null, created_at: at },
    { id: 2, action: 'update', label: { name: 'ai:ready' }, user: null, created_at: at },
  ]) {
    const { call } = paths(() => [bad]);
    assert.equal(await new GitlabForge(call).labelEvents(repo, 4, 'issue'), null);
  }
});
