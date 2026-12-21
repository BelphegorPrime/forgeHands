// @ts-nocheck -- fixtures are deliberately loose; src/ is checked strictly.
// The prompts that teach a worker to report a missing file as a `Needs files:` line, and a reviewer to report it as a scope finding.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPrompt } from '#src/agent/prompt.js';
import { loadConfig } from '#src/config.js';
import { ciEvent, env, repo, reviewEnv, sensitiveRoutes, withCi } from './helpers/direct.ts';

const HEAD = 'a'.repeat(40);
const PLAN = 'ai:plan';
const SCOPE = /`Needs files: <path>, <path> — <reason>`/;
const NO_WIDEN = /do not widen the ticket and do not push a workaround/;

const issueEvent = (label = 'ai:ready', extra = {}) => ({
  type: 'issue.labeled',
  repository: { full_name: repo, default_branch: 'main', clone_url: 'https://forge.example/owner/hello.git' },
  issue: {
    number: 26,
    title: 'Teach the workers',
    body: '## Files\n\n- src/a.ts\n\n## Steps\n\n1. Change it.',
    html_url: 'https://forge.example/owner/hello/issues/26',
    labels: [],
  },
  label,
  sender: { login: 'marcel' },
  ...extra,
});

const pullEvent = (type, extra = {}) => ({
  ...ciEvent('success', { sha: HEAD }),
  type,
  issue: { number: 26, title: 'Teach the workers', body: 'Acceptance: it works.', labels: [] },
  ...extra,
});

const config = (extra = {}) => loadConfig(env(withCi(extra)));
const nativeConfig = () => loadConfig(env(reviewEnv()));

test('an issue worker is told to ask for a missing file in one Needs files line on the issue', () => {
  const text = buildPrompt(issueEvent(), config());
  assert.match(text, SCOPE);
  assert.match(text, /on the issue \(POST .*\/issues\/26\/comments\)/);
  assert.match(text, NO_WIDEN);
});

test('a planner run gets the same request on the issue and no widening', () => {
  const planner = loadConfig(
    env({
      LABEL_ROUTES: JSON.stringify({ [PLAN]: { profile: '11111111-1111-4111-8111-111111111111', tier: 'strong' } }),
    }),
  );
  const text = buildPrompt(issueEvent(PLAN), planner);
  assert.match(text, SCOPE);
  assert.match(text, NO_WIDEN);
});

test('an issue worker is told that a path named by someone else grants no scope', () => {
  const text = buildPrompt(issueEvent(), config());
  assert.match(text, /Files section does not list/);
  assert.match(text, /then stop\./);
});

test('a follow-up of a pull request asks for the file on the pull request conversation', () => {
  const text = buildPrompt(pullEvent('pull_request.review_rejected', { label: 'ai:changes' }), nativeConfig());
  assert.match(text, SCOPE);
  assert.match(text, /on the pull request \(POST .*\/issues\/34\/comments\)/);
  assert.match(text, /same branch/i);
});

test('a CI fix round asks for the file on the pull request conversation', () => {
  const text = buildPrompt(pullEvent('ci.failure'), config());
  assert.match(text, SCOPE);
  assert.match(text, /on the pull request \(POST .*\/issues\/34\/comments\)/);
});

test('a bot pull request gets no scope request, since it has no ticket', () => {
  const bot = { bot: true };
  for (const type of ['pull_request.review_rejected', 'ci.failure']) {
    const text = buildPrompt(pullEvent(type, bot), config());
    assert.ok(!text.includes('Needs files'), type + ' must not mention Needs files');
  }
});

test('a comment-mode reviewer lists missing paths as a scope finding inside its NOT OK verdict', () => {
  const text = buildPrompt(pullEvent('ci.success'), config());
  assert.match(text, /Scope: if the change cannot be judged/);
  assert.match(text, /inside the NOT OK verdict/);
  assert.match(text, /your review grants no scope/);
});

test('a native reviewer lists missing paths as a scope finding inside its NOT OK verdict', () => {
  const text = buildPrompt(pullEvent('ci.success'), nativeConfig());
  assert.match(text, /inside the NOT OK verdict/);
  assert.match(text, /your review grants no scope/);
});

test('a security reviewer lists missing paths as a scope finding inside its CONCERNS verdict', () => {
  const text = buildPrompt(
    pullEvent('ci.sensitive', { label: 'sensitive:review' }),
    config({ LABEL_ROUTES: sensitiveRoutes() }),
  );
  assert.match(text, /inside the CONCERNS verdict/);
  assert.match(text, /your review grants no scope/);
});

test('a bot pull request review gets no scope finding, since it has no ticket', () => {
  const bot = { bot: true };
  for (const cfg of [config(), nativeConfig()]) {
    const text = buildPrompt(pullEvent('ci.success', bot), cfg);
    assert.ok(!text.includes('Needs files'), 'a bot review must not mention Needs files');
  }
  const sensitive = buildPrompt(pullEvent('ci.sensitive', { ...bot, label: 'sensitive:review' }), config());
  assert.ok(!sensitive.includes('Needs files'), 'a bot security review must not mention Needs files');
});

test('the scope lines keep the untrusted delimiters of the ticket text', () => {
  for (const text of [
    buildPrompt(issueEvent(), config()),
    buildPrompt(pullEvent('ci.success'), config()),
    buildPrompt(pullEvent('ci.sensitive', { label: 'sensitive:review' }), config()),
  ]) {
    assert.ok(text.includes('<<<UNTRUSTED_ISSUE_TEXT'), 'the opening marker stays');
    assert.ok(text.includes('UNTRUSTED_ISSUE_TEXT>>>'), 'the closing marker stays');
  }
});

test('a scope approval prompt asks for no Needs files line, since it decides on paths and requests none', () => {
  const approval = { ...issueEvent(), scopeApproval: { requestJobId: 'job-26', paths: ['src/b.ts'] } };
  const text = buildPrompt(approval, config());
  assert.match(text, /Scope decision: /);
  assert.ok(!text.includes('Needs files'), 'a scope approval must not ask a worker for files');
  assert.ok(!text.includes('do not widen the ticket'), 'a scope approval has no worker instructions');
});

test('an issue worker started by a label from a sender outside the allowed list still gets the request line', () => {
  const text = buildPrompt(issueEvent('ai:ready', { sender: { login: 'someone-else' } }), config());
  assert.match(text, SCOPE);
  assert.match(text, NO_WIDEN);
});
