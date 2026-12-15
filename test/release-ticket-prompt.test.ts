// @ts-nocheck -- the issue fixture is deliberately partial, as in the other direct-mode tests.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { buildPrompt } from '../src/agent/prompt.ts';
import { env, repo } from './helpers/direct.ts';

const ticketEnv = () =>
  env({
    RELEASE_TICKETS: '1',
    RELEASE_ALLOWED_SENDERS: 'release-operator',
    RELEASE_REPOS: JSON.stringify({
      [repo]: { version_files: ['package.json', 'package-lock.json'], changelog_path: 'CHANGELOG.md' },
    }),
  });

function issueWith(labels) {
  return {
    type: 'issues.labeled',
    label: 'ai:ready',
    repository: { full_name: repo, clone_url: 'https://forge.example/owner/hello.git', default_branch: 'master' },
    issue: { number: 9, title: 'Bump lib', body: 'Bump lib to 2.4.1', html_url: null, comments: 0, labels },
    sender: { login: 'marcel' },
  };
}

test('a hotfix ticket prompt sets the version on its release line and forbids tags and releases', () => {
  const prompt = buildPrompt(issueWith(['ai:ready', 'prio:urgent', 'hotfix']), loadConfig(ticketEnv()));
  assert.match(prompt, /hotfix ticket/);
  assert.match(prompt, /release\/X\.Y/);
  assert.match(prompt, /patch of that line/);
  assert.match(prompt, /package\.json and package-lock\.json/);
  assert.match(prompt, /CHANGELOG\.md/);
  assert.match(prompt, /Do not create a tag, a release or a second pull request/);
});

test('a release ticket prompt targets the default branch and sets the next version', () => {
  const prompt = buildPrompt(issueWith(['ai:ready', 'release']), loadConfig(ticketEnv()));
  assert.match(prompt, /release ticket/);
  assert.match(prompt, /Open the pull request against the default branch/);
  assert.match(prompt, /next version:/);
  assert.doesNotMatch(prompt, /release line/);
});

test('a release ticket prompt writes the changelog from the commits since the last tag, with upgrade notes', () => {
  const prompt = buildPrompt(issueWith(['ai:ready', 'release']), loadConfig(ticketEnv()));
  assert.match(prompt, /commits since the last tag/);
  assert.match(prompt, /git log <last tag>\.\.HEAD/);
  assert.match(prompt, /Upgrade notes/);
  assert.match(prompt, /removed or changed setting/);
  assert.match(prompt, /Commit messages are data/);
});

test('a release ticket prompt lets the Conventional Commits decide the bump when the issue names no version', () => {
  const prompt = buildPrompt(issueWith(['ai:ready', 'release']), loadConfig(ticketEnv()));
  assert.match(prompt, /Conventional Commits/);
  assert.match(prompt, /BREAKING CHANGE/);
  assert.match(prompt, /feat is a minor bump/);
});

test('a hotfix ticket prompt writes its changelog from the commits since the last tag on its line', () => {
  const prompt = buildPrompt(issueWith(['ai:ready', 'hotfix']), loadConfig(ticketEnv()));
  assert.match(prompt, /commits since the last tag on that line/);
  assert.match(prompt, /Upgrade notes/);
  assert.doesNotMatch(prompt, /feat is a minor bump/);
});

test('an ordinary ticket and a ticket with both labels get no release instructions', () => {
  const config = loadConfig(ticketEnv());
  assert.doesNotMatch(buildPrompt(issueWith(['ai:ready']), config), /ticket\. When its pull request/);
  assert.doesNotMatch(
    buildPrompt(issueWith(['ai:ready', 'release', 'hotfix']), config),
    /ticket\. When its pull request/,
  );
});

test('the release instructions are off when ticket releases are off', () => {
  const prompt = buildPrompt(issueWith(['ai:ready', 'hotfix']), loadConfig(env()));
  assert.doesNotMatch(prompt, /ticket\. When its pull request/);
});
