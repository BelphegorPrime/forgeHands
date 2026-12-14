// @ts-nocheck -- fixtures are deliberately loose; src/ is checked strictly.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPrompt } from '../src/agent/prompt.ts';
import { loadConfig } from '../src/config.ts';
import { env, repo } from './helpers/direct.ts';

const headSha = 'b'.repeat(40);

function epicEvent(overrides = {}) {
  return {
    type: 'epic.done',
    repository: {
      full_name: repo,
      default_branch: 'main',
      clone_url: 'https://forge.example/owner/hello.git',
    },
    issue: {
      number: 10,
      title: 'Epic',
      body: 'Criterion one.',
      html_url: 'https://forge.example/owner/hello/issues/10',
      labels: [],
    },
    epic: { children: [{ number: 11, title: 'Child' }], head_sha: headSha },
    sender: 'marcel',
    ...overrides,
  };
}

const managedConfig = () => loadConfig(env({ FORGE: 'forgejo', EPIC_MANAGED_REPOS: repo }));
const unmanagedConfig = () => loadConfig(env({ FORGE: 'forgejo' }));
const emptyManagedConfig = () => loadConfig(env({ FORGE: 'forgejo', EPIC_MANAGED_REPOS: '' }));

test('a managed repository gets the read-only prompt with the result block and no token', () => {
  const prompt = buildPrompt(epicEvent(), managedConfig());
  assert.match(prompt, /FORGEHANDS-EPIC-RESULT v1/);
  assert.match(prompt, /END-FORGEHANDS-EPIC-RESULT/);
  assert.match(prompt, /EPIC_REVIEWER_SSH_KEY/);
  assert.ok(prompt.includes(headSha));
  assert.match(prompt, /at most 25 tool calls/);
  assert.ok(prompt.includes('<<'));
  assert.ok(!prompt.includes('FORGEJO_TOKEN'));
  assert.ok(!prompt.includes('FORGE_TOKEN'));
  assert.ok(!prompt.includes('git config --global'));
  assert.ok(!prompt.includes('POST '));
  assert.ok(!prompt.includes('PATCH '));
});

test('a managed epic without a head sha names the default branch and still has the result block', () => {
  const event = epicEvent({ epic: { children: [{ number: 11, title: 'Child' }] } });
  const prompt = buildPrompt(event, managedConfig());
  assert.match(prompt, /main/);
  assert.match(prompt, /FORGEHANDS-EPIC-RESULT v1/);
  assert.match(prompt, /END-FORGEHANDS-EPIC-RESULT/);
});

test('an unmanaged repository gets exactly the old epic prompt', () => {
  const prompt = buildPrompt(epicEvent(), unmanagedConfig());
  assert.match(prompt, /FORGEJO_TOKEN/);
  assert.ok(!prompt.includes('FORGEHANDS-EPIC-RESULT'));
  assert.equal(prompt, buildPrompt(epicEvent(), emptyManagedConfig()));
  assert.match(prompt, /close the epic/);
});

test('a managed repository matches regardless of the case of the repository name', () => {
  const event = epicEvent({
    repository: {
      full_name: 'Owner/Hello',
      default_branch: 'main',
      clone_url: 'https://forge.example/Owner/Hello.git',
    },
  });
  const prompt = buildPrompt(event, managedConfig());
  assert.match(prompt, /FORGEHANDS-EPIC-RESULT v1/);
});

