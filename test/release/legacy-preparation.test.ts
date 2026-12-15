import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { beginLegacyReleaseForReview, type LegacyPreparationHost } from '../../src/release/legacy-preparation.ts';
import type { DirectConfig, Job } from '../../src/types.ts';

const repo = 'group/project';
const label = 'ai:release';
const source = 'a'.repeat(40);
const baseline = 'b'.repeat(40);

test('a verified legacy request starts one isolated preparation, with exact inputs and fresh checks', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fh-legacy-preparation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const job = {
    status: 'queued',
    label,
    heldRelease: true,
    releaseAuthorization: { repository: repo, issue: 42, label, login: 'operator', deliveryId: 'native-d1' },
    event: {
      source: 'gitlab',
      type: 'issues.labeled',
      label,
      sender: { login: 'operator' },
      repository: { full_name: repo },
      issue: { number: 42, labels: [label], title: 'Release patch', body: 'Private ticket text' },
    },
  } as Job;
  let calls = 0;
  let changed = false;
  const host: LegacyPreparationHost = {
    config: {
      forge: 'gitlab',
      forgeAccess: { url: 'https://forge.invalid', token: 'never-forward-this' },
      allowedRepos: new Set([repo]),
      allowedSenders: null,
      releaseAllowedSenders: new Set(['operator']),
      releaseRepos: new Map([[repo, { tagPattern: 'rel-{version}', prereleaseIdentifier: 'rc' }]]),
      routes: new Map([[label, { kind: 'release' }]]),
      holdLabel: 'ai:hold',
      blockedLabel: 'ai:blocked',
      operatorLabel: 'ai:operator',
    } as DirectConfig,
    forge: {
      kind: 'gitlab',
      getReleaseIssue: async () => ({
        number: 42,
        state: 'open',
        title: 'Release patch',
        body: '',
        labels: [{ id: label, name: label }],
      }),
      releaseDependencies: async () => [],
      listTags: async () => ['rel-1.6.1'],
    },
    directory,
    transport: {
      start: async (input) => {
        calls++;
        assert.deepEqual(input, {
          repository: repo,
          version: '1.6.2',
          baseline,
          source,
          changes: [{ sha: source, subject: 'Fix release validation' }],
        });
        return { status: 'started', conversationId: 'one' };
      },
      poll: async () => ({ status: 'pending' }),
    },
    readVerifiedRange: async () => ({
      baselineTag: 'rel-1.6.1',
      baseline,
      source: changed ? 'f'.repeat(40) : source,
      changes: [{ sha: source, subject: 'Fix release validation' }],
    }),
  };
  assert.equal((await beginLegacyReleaseForReview({ ...host, transport: null }, job)).status, 'blocked');
  const first = await beginLegacyReleaseForReview(host, job);
  assert.equal(first.status, 'started');
  const replay = await beginLegacyReleaseForReview(host, job);
  assert.equal(replay.status === 'started' && replay.reused, true);
  changed = true;
  assert.equal((await beginLegacyReleaseForReview(host, job)).status, 'blocked');
  assert.equal(calls, 1);
});
