import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readRiskChecks } from '../src/agent/checks.ts';
import type { Forge } from '../src/types/forge.ts';

const SHA = 'a'.repeat(40);
const repo = 'owner/repo';
const trusted = new Set(['forge-ci']);
const row = (context: string, state = 'success', login = 'forge-ci') => ({
  context,
  state,
  creator: { login },
});

function fixture(response: unknown) {
  const calls: string[][] = [];
  const forge = {
    async commitStatus(repository: string, sha: string) {
      calls.push([repository, sha]);
      if (response instanceof Error) throw response;
      return response;
    },
  } as unknown as Forge;
  return { calls, forge };
}

test('risk checks read the exact head and trust the exact raw name and configured publisher', async () => {
  const { calls, forge } = fixture({
    sha: SHA,
    state: 'failure',
    total_count: 2,
    statuses: [row('build'), row('unrelated', 'failure')],
  });
  assert.deepEqual(await readRiskChecks(forge, repo, SHA, ['z', 'build', 'a', 'a'], trusted), {
    missing: ['a', 'z'],
  });
  assert.deepEqual(calls, [[repo, SHA]]);
  assert.deepEqual(await readRiskChecks(forge, repo, SHA, [], trusted), { missing: [] });
  assert.equal(calls.length, 1);
});

test('wrong, missing or incomplete commit status cannot satisfy risk checks', async () => {
  const entries = [row('build')];
  for (const response of [
    { sha: 'b'.repeat(40), total_count: 1, statuses: entries },
    { total_count: 1, statuses: entries },
    { sha: SHA, total_count: 2, statuses: entries },
    { sha: SHA, total_count: '1', statuses: entries },
    { sha: SHA, total_count: 1001, statuses: entries },
    { sha: SHA, total_count: 1, statuses: [null] },
    { sha: SHA, total_count: 0, state: 'success', statuses: [] },
    {
      sha: SHA,
      total_count: 1,
      statuses: [{ context: 'build', status: 'success', state: 'pending', creator: { login: 'forge-ci' } }],
    },
    new Error('unreadable'),
  ]) {
    const { forge } = fixture(response);
    assert.deepEqual(await readRiskChecks(forge, repo, SHA, ['build'], trusted), { missing: ['build'] });
  }
});

test('risk check names do not normalize; untrusted, missing and competing status entries are unverified', async () => {
  for (const statuses of [
    [row('Build')],
    [row('build\t')],
    [row('build', 'success', 'Forge-CI')],
    [{ context: 'build', status: 'success' }],
    [row('build'), row('build', 'failure')],
    [row('build', 'failure'), row('build')],
    [row('build'), row('build')],
    [row('build'), row('build', 'success', 'other')],
  ]) {
    const { forge } = fixture({ sha: SHA, total_count: statuses.length, statuses });
    assert.deepEqual(await readRiskChecks(forge, repo, SHA, ['build'], trusted), { missing: ['build'] });
  }
});
