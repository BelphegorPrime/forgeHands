// @ts-nocheck -- the issue fixture is deliberately partial, as in the other direct-mode tests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPrompt } from '../src/agent/prompt.ts';
import { loadConfig } from '../src/config.ts';
import { env, repo } from './helpers/direct.ts';

const plannerIssue = {
  type: 'issues.labeled',
  label: 'ai:plan',
  repository: { full_name: repo, clone_url: 'https://forge.example/owner/hello.git', default_branch: 'master' },
  issue: {
    number: 9,
    title: 'Add a switch',
    body: 'Add a switch to the status page',
    html_url: null,
    comments: 0,
    labels: ['ai:plan'],
  },
  sender: { login: 'marcel' },
};

test('a planner prompt carries the release suggestion rules only when RELEASE_SUGGESTION is on', () => {
  const on = buildPrompt(plannerIssue, loadConfig(env({ RELEASE_SUGGESTION: '1' })));
  assert.match(on, /Release suggestion \(advisory\)/);
  assert.match(on, /`minor` for a new capability that is compatible/);
  assert.match(on, /`patch` for fixes only/);
  assert.match(on, /Stability and versioning/);
  assert.match(on, /suggest no major/);
  assert.match(on, /Before 1\.0\.0 a breaking change is a minor/);
  assert.match(on, /Set the label `release-suggested` on this ticket, once/);
  assert.match(on, /never `release`, `hotfix` or any route label/);
  assert.match(on, /Do not write a second comment for it/);

  const off = buildPrompt(plannerIssue, loadConfig(env()));
  assert.doesNotMatch(off, /Release suggestion/);
  assert.doesNotMatch(off, /release-suggested/);
});

test('RELEASE_SUGGESTION accepts only 0 or 1, and its label cannot be a route', () => {
  assert.throws(() => loadConfig(env({ RELEASE_SUGGESTION: 'yes' })), /RELEASE_SUGGESTION must be 1 or 0/);
  assert.equal(loadConfig(env({ RELEASE_SUGGESTION: '1' })).releaseSuggestion, true);
  assert.equal(loadConfig(env()).releaseSuggestion, false);
  const routes = JSON.stringify({
    'ai:plan': { profile: '00000000-0000-4000-8000-000000000001', tier: 'strong' },
    'Release-Suggested': { profile: '00000000-0000-4000-8000-000000000002', tier: 'free' },
  });
  assert.throws(
    () => loadConfig(env({ RELEASE_SUGGESTION: '1', LABEL_ROUTES: routes })),
    /to be absent from LABEL_ROUTES/,
  );
  // Off, the same label is an ordinary route and the configuration is accepted, as before.
  assert.equal(loadConfig(env({ LABEL_ROUTES: routes })).releaseSuggestion, false);
});
