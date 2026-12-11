import assert from 'node:assert/strict';
import test from 'node:test';
import { readRiskDiff } from '../src/agent/risk-diff.ts';
import { GiteaForge } from '../src/forge/gitea/index.ts';
import { GitlabForge } from '../src/forge/gitlab/index.ts';
import type { Forge, Transport } from '../src/types/forge.ts';

const forge = { kind: 'forgejo' } as unknown as Forge;

test('a provider with no riskDiff answers unknown', async () => {
  assert.deepEqual(await readRiskDiff(forge, 'owner/repo', 1, 'h'.repeat(40)), {
    status: 'unknown',
    reason: 'provider has no riskDiff',
  });
});

test('a read that throws answers unknown without leaking the error text', async () => {
  const failing = {
    kind: 'forgejo',
    riskDiff: () => Promise.reject(new Error('https://secret.example/x')),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(failing, 'owner/repo', 1, 'h'.repeat(40)), {
    status: 'unknown',
    reason: 'read failed',
  });
});

test('a complete diff echoing a different head than requested answers unknown as malformed', async () => {
  const echo = {
    kind: 'forgejo',
    riskDiff: () =>
      Promise.resolve({
        status: 'complete',
        head: 'c'.repeat(40),
        mergeBase: 'b'.repeat(40),
        changes: [{ path: 'a.ts', kind: 'modified' }],
      }),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(echo, 'owner/repo', 1, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'malformed diff',
  });
});

test('a valid complete diff is returned unchanged', async () => {
  const valid = {
    status: 'complete',
    head: 'a'.repeat(40),
    mergeBase: 'b'.repeat(40),
    changes: [
      { path: 'a.ts', kind: 'modified' },
      { path: 'b.ts', previousPath: 'c.ts', kind: 'renamed' },
    ],
  };
  const provider = {
    kind: 'forgejo',
    riskDiff: () => Promise.resolve(valid),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(provider, 'owner/repo', 1, 'a'.repeat(40)), valid);
});

test('a renamed change without previousPath answers unknown as malformed', async () => {
  const malformed = {
    kind: 'forgejo',
    riskDiff: () =>
      Promise.resolve({
        status: 'complete',
        head: 'a'.repeat(40),
        mergeBase: 'b'.repeat(40),
        changes: [{ path: 'b.ts', kind: 'renamed' }],
      }),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(malformed, 'owner/repo', 1, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'malformed diff',
  });
});

test('a changes field that is not an array answers unknown as malformed', async () => {
  const malformed = {
    kind: 'forgejo',
    riskDiff: () =>
      Promise.resolve({
        status: 'complete',
        head: 'a'.repeat(40),
        mergeBase: 'b'.repeat(40),
        changes: {},
      }),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(malformed, 'owner/repo', 1, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'malformed diff',
  });
});

test('a mergeBase that is not a 40-hex SHA answers unknown as malformed', async () => {
  const malformed = {
    kind: 'forgejo',
    riskDiff: () =>
      Promise.resolve({
        status: 'complete',
        head: 'a'.repeat(40),
        mergeBase: 'abc',
        changes: [],
      }),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(malformed, 'owner/repo', 1, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'malformed diff',
  });
});

test('an unknown result with a reason is returned unchanged', async () => {
  const provider = {
    kind: 'forgejo',
    riskDiff: () => Promise.resolve({ status: 'unknown', reason: 'too many files' }),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(provider, 'owner/repo', 1, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'too many files',
  });
});

test('an unknown result without a reason answers unknown as malformed', async () => {
  const provider = {
    kind: 'forgejo',
    riskDiff: () => Promise.resolve({ status: 'unknown' }),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(provider, 'owner/repo', 1, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'malformed diff',
  });
});

test('a null result answers unknown as malformed', async () => {
  const provider = {
    kind: 'forgejo',
    riskDiff: () => Promise.resolve(null),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(provider, 'owner/repo', 1, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'malformed diff',
  });
});

test('an unrecognized result status answers unknown as malformed', async () => {
  const provider = {
    kind: 'forgejo',
    riskDiff: () => Promise.resolve({ status: 'bogus', reason: 'not a supported status' }),
  } as unknown as Forge;
  assert.deepEqual(await readRiskDiff(provider, 'owner/repo', 1, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'malformed diff',
  });
});

test('GitLab without a risk diff capability returns unknown without using transport', async () => {
  let calls = 0;
  const adapter = new GitlabForge(async () => {
    calls++;
    throw new Error('unexpected GitLab request');
  });
  assert.equal((adapter as Forge).riskDiff, undefined);
  assert.deepEqual(await readRiskDiff(adapter, 'owner/repo', 7, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'provider has no riskDiff',
  });
  assert.equal(calls, 0);
});

test('Gitea returns an exact-head complete diff through the shared read boundary', async () => {
  const repository = 'owner/repo';
  const head = 'a'.repeat(40);
  const mergeBase = 'b'.repeat(40);
  const pull = '/pulls/7';
  const compare = `/compare/${mergeBase}...${head}?files=true`;
  const files = pull + '/files?limit=50&page=1';
  const calls: string[] = [];
  const call: Transport = async (repo, method, path) => {
    assert.equal(repo, repository);
    assert.equal(method, 'GET');
    calls.push(path);
    if (path === pull) return { head: { sha: head }, merge_base: mergeBase, changed_files: 1 };
    if (path === compare) return { files: [{ filename: 'src/a.ts', status: 'modified' }] };
    if (path === files) return [{ filename: 'src/a.ts', status: 'changed' }];
    throw new Error('unexpected Gitea request');
  };

  assert.deepEqual(await readRiskDiff(new GiteaForge(call), repository, 7, head), {
    status: 'complete',
    head,
    mergeBase,
    changes: [{ path: 'src/a.ts', kind: 'modified' }],
  });
  assert.deepEqual(calls, [pull, compare, files, pull]);
});

test('Gitea returns unknown when its current head differs from the requested head', async () => {
  const calls: string[] = [];
  const adapter = new GiteaForge(async (_repo, _method, path) => {
    calls.push(path);
    return { head: { sha: 'c'.repeat(40) }, merge_base: 'b'.repeat(40), changed_files: 1 };
  });

  assert.deepEqual(await readRiskDiff(adapter, 'owner/repo', 7, 'a'.repeat(40)), {
    status: 'unknown',
    reason: 'unverified Forgejo diff',
  });
  assert.deepEqual(calls, ['/pulls/7']);
});

test('a Gitea transport error cannot leak its token text through readRiskDiff', async () => {
  const calls: string[] = [];
  const adapter = new GiteaForge(async (_repo, _method, path) => {
    calls.push(path);
    throw new Error('token abc');
  });
  const result = await readRiskDiff(adapter, 'owner/repo', 7, 'a'.repeat(40));
  assert.deepEqual(result, { status: 'unknown', reason: 'unverified Forgejo diff' });
  assert.doesNotMatch(JSON.stringify(result), /token abc/);
  assert.deepEqual(calls, ['/pulls/7']);
});
