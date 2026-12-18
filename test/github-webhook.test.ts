// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { GitHubForge, githubTransport } from '#src/forge/github/index.js';
import { normalizeGitHubEvent, verifyGitHubSignature } from '#src/forge/github/webhook.js';

const secret = 'whsec-test';
const sha = 'a'.repeat(40);
const allowed = new Set(['owner/repo']);
const options = { ci: { failure: 'ci:failure', success: 'ci:success' }, reviews: true, comments: { human: null } };

const repository = {
  id: 1,
  full_name: 'owner/repo',
  html_url: 'https://github.com/owner/repo',
  clone_url: 'https://github.com/owner/repo.git',
  default_branch: 'main',
};

function sign(body) {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
}

function pullRequest(action, extra = {}) {
  return {
    action,
    number: 9,
    repository,
    sender: { login: 'agent' },
    pull_request: {
      number: 9,
      title: 'feat: a thing',
      body: 'body',
      state: 'open',
      merged: false,
      html_url: 'https://github.com/owner/repo/pull/9',
      user: { login: 'agent' },
      head: { ref: 'ai/issue-5', sha, repo: { id: 1, full_name: 'owner/repo' } },
      base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: 1, full_name: 'owner/repo' } },
      updated_at: '2026-12-18T10:00:00Z',
      labels: [],
    },
    ...extra,
  };
}

test('github webhook: a body is accepted only with the exact X-Hub-Signature-256 of the secret, and a bad or missing signature is refused', () => {
  const raw = Buffer.from('{"action":"opened"}');
  assert.equal(verifyGitHubSignature(secret, raw, sign(raw)), true);
  assert.equal(verifyGitHubSignature('other', raw, sign(raw)), false);
  assert.equal(verifyGitHubSignature(secret, raw, undefined), false);
  assert.equal(verifyGitHubSignature(secret, raw, 'sha1=' + 'a'.repeat(40)), false);
  assert.equal(verifyGitHubSignature(secret, Buffer.from('{"action":"closed"}'), sign(raw)), false);
});

test('github webhook: the forge reads GitHub headers for the event name, the delivery id and the signature', () => {
  const forge = new GitHubForge(githubTransport({ timeoutMs: 1000 }, fetch));
  const raw = Buffer.from('{}');
  const headers = {
    'x-github-event': 'pull_request',
    'x-github-delivery': 'abc-123-x',
    'x-hub-signature-256': sign(raw),
  };
  assert.equal(forge.webhookPath, '/webhooks/github');
  assert.equal(forge.eventName(headers), 'pull_request');
  assert.equal(forge.deliveryId(headers, raw, 'pull_request'), 'abc-123-x');
  assert.equal(forge.verifyWebhook(secret, raw, headers), true);
});

test('github webhook: a delivery without a usable delivery id gets a stable id from the event and the body', () => {
  const forge = new GitHubForge(githubTransport({ timeoutMs: 1000 }, fetch));
  const raw = Buffer.from('{"x":1}');
  const first = forge.deliveryId({}, raw, 'push');
  assert.equal(first, forge.deliveryId({ 'x-github-delivery': 'bad id with spaces' }, raw, 'push'));
  assert.notEqual(first, forge.deliveryId({}, raw, 'issues'));
});

test('github webhook: a label added to an open pull request of an agent branch becomes an event of this repository, with source github', () => {
  const payload = pullRequest('labeled', {
    label: { id: 1, name: 'ai:plan' },
  });
  payload.pull_request.labels = [{ id: 1, name: 'ai:plan' }];
  const event = normalizeGitHubEvent('pull_request', payload, allowed, ['ai:plan'], {
    ...options,
    prLabels: ['ai:plan'],
  });
  assert.ok(event, 'an event is expected');
  assert.equal(event.source, 'github');
  assert.equal(event.repository.full_name, 'owner/repo');
});

test("github webhook: a new head on an agent branch (synchronize) is read like Forgejo's synchronized when branch pushes count", () => {
  const event = normalizeGitHubEvent('pull_request', pullRequest('synchronize'), allowed, [], {
    ...options,
    branchPushes: true,
  });
  assert.ok(event, 'an event is expected');
  assert.equal(event.source, 'github');
});

test('github webhook: a pull request from another repository than ALLOWED_REPOS is ignored', () => {
  const payload = pullRequest('opened', {
    repository: { ...repository, full_name: 'other/repo' },
  });
  assert.equal(normalizeGitHubEvent('pull_request', payload, allowed, [], options), null);
});

test('github webhook: a review with state approved becomes the approved verdict event, changes_requested the rejected one', () => {
  const review = (state) => ({
    ...pullRequest('submitted'),
    action: 'submitted',
    review: { id: 11, state, body: 'ok', user: { login: 'reviewer' }, commit_id: sha },
  });
  const approved = normalizeGitHubEvent('pull_request_review', review('approved'), allowed, [], options);
  assert.equal(approved?.type, 'pull_request.review_approved');
  const rejected = normalizeGitHubEvent('pull_request_review', review('changes_requested'), allowed, [], options);
  assert.equal(rejected?.type, 'pull_request.review_rejected');
});

test('github webhook: a review that is not submitted, or with an unknown state, is of no interest', () => {
  const edited = { ...pullRequest('edited'), review: { id: 1, state: 'approved' } };
  assert.equal(normalizeGitHubEvent('pull_request_review', edited, allowed, [], options), null);
  const unknown = { ...pullRequest('submitted'), review: { id: 1, state: 'dismissed' } };
  assert.equal(normalizeGitHubEvent('pull_request_review', unknown, allowed, [], options), null);
});

test('github webhook: a finished run of a pull request is a CI event with source github, through the Gitea reading of workflow_run', () => {
  const payload = {
    action: 'completed',
    repository,
    workflow_run: {
      id: 77,
      conclusion: 'failure',
      event: 'pull_request',
      head_sha: sha,
      path: '.github/workflows/test.yml@refs/pull/9/merge',
      html_url: 'https://github.com/owner/repo/actions/runs/77',
      pull_requests: [
        {
          number: 9,
          head: { ref: 'ai/issue-5', sha, repo: { id: 1 } },
          base: { ref: 'main', sha: 'b'.repeat(40), repo: { id: 1 } },
        },
      ],
    },
  };
  const event = normalizeGitHubEvent('workflow_run', payload, allowed, [], options);
  assert.equal(event?.type, 'ci.failure');
  assert.equal(event?.source, 'github');
  assert.equal(event?.ci?.run_id, 77);
});

test('github webhook: an event GitHub sends that ForgeHands does not read (ping, star) is of no interest', () => {
  assert.equal(normalizeGitHubEvent('ping', { zen: 'x', repository }, allowed, [], options), null);
  assert.equal(normalizeGitHubEvent('star', pullRequest('created'), allowed, [], options), null);
});
