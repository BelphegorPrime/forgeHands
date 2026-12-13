import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readRiskChecks } from '../src/agent/checks.ts';
import { createForge, createTransport } from '../src/forge/index.ts';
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
    async riskCommitStatus(repository: string, sha: string) {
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

test('Forgejo risk reads reject page-local counts without corroborating server completeness', async () => {
  const result = { sha: SHA, state: 'success', total_count: 1, statuses: [row('build')] };
  const path = '/api/v1/repos/' + repo + '/commits/' + SHA + '/status';
  for (const kind of ['forgejo', 'gitea'] as const) {
    for (const header of [null, 'bad', '1, 2', '2', '1']) {
      const paths: string[] = [];
      const config = {
        forge: kind,
        forgeAccess: { url: 'https://forge.example', token: 'test-fixture' },
        timeoutMs: 2000,
        dryRun: false,
        dryRunRepos: new Set<string>(),
      };
      const forge = createForge(
        config,
        createTransport(config, async (url, init) => {
          assert.equal(init?.method, 'GET');
          const requested = new URL(url instanceof Request ? url.url : url);
          paths.push(requested.pathname + requested.search);
          return Response.json(result, { headers: header === null ? {} : { 'x-total-count': header } });
        }),
      );
      assert.deepEqual(await readRiskChecks(forge, repo, SHA, ['build'], trusted), {
        missing: header === '1' ? [] : ['build'],
      });
      // Existing combined CI keeps both its exact request shape and response.
      assert.deepEqual(await forge.commitStatus(repo, SHA), result);
      assert.deepEqual(paths, [path + '?page=1&limit=1000', path]);
    }
  }
});

test('named risk checks never substitute the older provider aggregate', async () => {
  const forge = {
    commitStatus: async () => assert.fail('risk checks may not fall back to the legacy status reader'),
  } as unknown as Forge;
  assert.deepEqual(await readRiskChecks(forge, repo, SHA, ['build'], trusted), { missing: ['build'] });
});

test('a green aggregate without the named check does not satisfy the gate', async () => {
  const { forge } = fixture({ sha: SHA, state: 'success', total_count: 1, statuses: [row('unrelated')] });
  assert.deepEqual(await readRiskChecks(forge, repo, SHA, ['build'], trusted), { missing: ['build'] });
});

test('raw check names match exactly, not by the display text they sanitize to', async () => {
  // A control character is removed from the reviewer's display, but the raw name is a different check.
  const collision = fixture({ sha: SHA, total_count: 1, statuses: [row('build\u0000')] });
  assert.deepEqual(await readRiskChecks(collision.forge, repo, SHA, ['build'], trusted), { missing: ['build'] });

  // The exact raw name still has its own success; the colliding raw name is not a competing entry of it.
  const both = fixture({ sha: SHA, total_count: 2, statuses: [row('build'), row('build\u0000', 'failure')] });
  assert.deepEqual(await readRiskChecks(both.forge, repo, SHA, ['build'], trusted), { missing: [] });
});

test('a listing at the accepted bound counts, and anything beyond it never does', async () => {
  const atBound = Array.from({ length: 1000 }, (_, index) => row('check-' + index));
  atBound[999] = row('build');
  const ok = fixture({ sha: SHA, total_count: atBound.length, statuses: atBound });
  assert.deepEqual(await readRiskChecks(ok.forge, repo, SHA, ['build'], trusted), { missing: [] });

  const overBound = Array.from({ length: 1001 }, (_, index) => row('check-' + index));
  overBound[1000] = row('build');
  const truncated = fixture({ sha: SHA, total_count: overBound.length, statuses: overBound });
  assert.deepEqual(await readRiskChecks(truncated.forge, repo, SHA, ['build'], trusted), { missing: ['build'] });
});
