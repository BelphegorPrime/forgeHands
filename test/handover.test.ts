// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The hand-over: the metric, the ticket note, the notification, the comment with the mention and the blocked label, in one place.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handOver, targetOf, tellHuman } from '../src/agent/handover.ts';
import { loadConfig } from '../src/config.ts';

const WORKER = '22222222-2222-4222-8222-222222222222';
const repo = 'owner/hello';
const env = (extra = {}) => ({
  FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
  OPENHANDS_API_URL: 'http://openhands:8000/',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  ALLOWED_REPOS: repo,
  LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: WORKER, tier: 'free' } }),
  FORGE_TOKEN: 'tok',
  FORGE_URL: 'https://forge.example',
  HUMAN_LOGIN: 'marcel',
  ...extra,
});

const issueEvent = {
  repository: { full_name: repo },
  issue: { number: 7, title: 'The ticket', html_url: 'https://forge.example/owner/hello/issues/7' },
};
const pullEvent = {
  ...issueEvent,
  pull_request: { number: 8, html_url: 'https://forge.example/owner/hello/pulls/8' },
};

function setup(extra = {}, failComment = false) {
  const calls = [];
  const sent = [];
  const notes = [];
  const errors = [];
  const forge = {
    async addComment(...args) {
      if (failComment) throw new Error('forge down');
      calls.push(['comment', ...args]);
    },
    async findOrCreateLabel(repository, name) {
      calls.push(['label', repository, name]);
      return { name };
    },
    async addLabels(...args) {
      calls.push(['addLabels', ...args]);
    },
  };
  const deps = {
    config: loadConfig(env(extra)),
    forge,
    notifier: { wants: () => true, notify: (message, repository) => sent.push({ message, repository }) },
    logger: { error: (...args) => errors.push(args.join(' ')) },
    note: (ticket, patch) => notes.push([ticket, patch]),
    now: () => 1234,
  };
  return { deps, calls, sent, notes, errors };
}

test('a hand-over of a pull request comments with the mention and sets the blocked label', async () => {
  const { deps, calls, sent, notes } = setup();
  assert.equal(await handOver(deps, pullEvent, 'ForgeHands: stuck.', { reason: 'rounds_used_up' }), true);
  assert.deepEqual(calls[0], ['comment', repo, 8, '@marcel ForgeHands: stuck.', undefined]);
  assert.deepEqual(calls[1], ['label', repo, deps.config.blockedLabel]);
  assert.deepEqual(calls[2], ['addLabels', repo, 8, [{ name: deps.config.blockedLabel }], undefined]);
  assert.deepEqual(notes, [[repo + '#7', { blocked_at: 1234 }]]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].repository, repo);
});

test('a hand-over of an issue comments on the issue', async () => {
  const { deps, calls } = setup();
  await handOver(deps, issueEvent, 'ForgeHands: look at this.', { reason: 'epic_gaps' });
  assert.deepEqual(calls[0], ['comment', repo, 7, '@marcel ForgeHands: look at this.', 'issue']);
  assert.deepEqual(calls[2], ['addLabels', repo, 7, [{ name: deps.config.blockedLabel }], 'issue']);
});

test('a failed comment is logged and the tick goes on', async () => {
  const { deps, calls, errors, sent } = setup({}, true);
  assert.equal(await handOver(deps, pullEvent, 'ForgeHands: stuck.'), false);
  assert.deepEqual(calls, [], 'no label after a comment that did not go through');
  assert.match(errors[0], /could not mark the pull request: forge down/);
  assert.equal(sent.length, 1, 'the human is still told');
});

test('a strict hand-over throws the failed comment so the caller can act on it', async () => {
  const { deps } = setup({}, true);
  await assert.rejects(handOver(deps, pullEvent, 'x', { strict: true }), /forge down/);
});

test('a hand-over with label false only comments', async () => {
  const { deps, calls } = setup();
  await handOver(deps, issueEvent, 'x', { label: false });
  assert.deepEqual(
    calls.map((call) => call[0]),
    ['comment'],
  );
});

test('no HUMAN_LOGIN mention without a hand-over: a notification is not a comment, and HUMAN_MENTION=0 drops it', async () => {
  const quietRun = setup();
  tellHuman(quietRun.deps, 'blocked', issueEvent, { why: 'x' });
  assert.equal(quietRun.calls.length, 0, 'telling the human writes nothing to the forge');
  const off = setup({ HUMAN_MENTION: '0' });
  await handOver(off.deps, pullEvent, 'ForgeHands: stuck.');
  assert.equal(off.calls[0][3], 'ForgeHands: stuck.');
});

test('the target of an event is its pull request, or without one its issue', () => {
  assert.deepEqual(targetOf(pullEvent), {
    repository: repo,
    number: 8,
    pullRequest: true,
    title: 'The ticket',
    url: 'https://forge.example/owner/hello/pulls/8',
    ticket: repo + '#7',
  });
  assert.equal(targetOf(issueEvent).pullRequest, false);
  assert.equal(targetOf(issueEvent).number, 7);
});
