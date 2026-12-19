// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The labels the configuration names are created on every allowed repository at start (label-sync.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configuredLabels, syncConfiguredLabels } from '#src/agent/label-sync.js';
import { loadConfig } from '#src/config.js';
import { env, repo, withCi } from './helpers/direct.ts';

test('the configured labels are the route names and the labels the operator names, each once', () => {
  const config = loadConfig(env(withCi({ BLOCKED_LABEL: 'needs-human', HOLD_LABEL: 'ai:hold' })));
  const labels = configuredLabels(config);
  const names = labels.map((label) => label.name);
  assert.equal(new Set(names).size, names.length, 'no label is listed twice');
  for (const expected of ['ai:ready', 'ai:changes', 'needs-human', 'ai:hold', 'ai:approved', 'ai:escalate']) {
    assert.ok(names.includes(expected), expected + ' is synced');
  }
  // A route that shares its name with the changes label keeps the colour of the changes label.
  assert.equal(labels.find((label) => label.name === 'ai:changes').color, '#d4c5f9');
  assert.equal(labels.find((label) => label.name === 'needs-human').color, '#b60205');
});

test('the labels are created on every allowed repository and a failing repository does not stop the others', async () => {
  const calls = [];
  const forge = {
    async findOrCreateLabel(repository, name, color) {
      calls.push([repository, name, color]);
      if (repository === 'bad/repo') throw new Error('404 repository not found');
      return { name, color };
    },
  };
  const labels = [{ name: 'ai:ready', color: '#0e8a16' }];
  const result = await syncConfiguredLabels(forge, [repo, 'bad/repo', 'other/repo'], labels);
  assert.deepEqual(
    calls.map((call) => call[0]),
    [repo, 'bad/repo', 'other/repo'],
  );
  assert.deepEqual(calls[0], [repo, 'ai:ready', '#0e8a16']);
  assert.equal(result.ensured, 2);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0], /^bad\/repo ai:ready: 404/);
});

test('labels of one group get distinct shades of the group colour, and the list has no repeated colour', () => {
  const config = loadConfig(env(withCi({ EPIC_LABEL: 'ai:plan,ai:close', SPLIT_LABEL: 'ai:split' })));
  const labels = configuredLabels(config);
  const colours = labels.map((label) => label.color);
  assert.equal(new Set(colours).size, colours.length, 'every label has its own colour');
  // The routes share one base colour; they stay in its hue, a little lighter or darker each.
  const routes = labels.filter((label) => label.name.startsWith('ai:') && config.routes.has(label.name));
  assert.ok(routes.length >= 2);
  assert.equal(new Set(routes.map((label) => label.color)).size, routes.length);
});
