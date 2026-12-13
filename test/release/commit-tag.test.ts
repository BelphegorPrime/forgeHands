import assert from 'node:assert/strict';
import test from 'node:test';
import { commitReleaseTag, type PipelineTags, type VerifiedRelease } from '../../src/release/commit-tag.ts';

const release: VerifiedRelease = {
  status: 'verified',
  repository: 'example/project',
  pullRequest: 8,
  tag: 'v1.0.0-rc.9',
  commitSha: 'b'.repeat(40),
};

test('a closed release gate performs no forge reads or writes', async () => {
  const unexpected = () => assert.fail('tag adapter was called');
  const tags = { observe: unexpected, create: unexpected };
  assert.deepEqual(await commitReleaseTag({ status: 'blocked', reason: 'release_not_confirmed' }, tags), {
    status: 'blocked',
    reason: 'release_gate_closed',
  });
});

test('one verified release writes at most one exact tag across a retry', async () => {
  let target: string | null = null;
  let writes = 0;
  const tags: PipelineTags = {
    observe: async () => (target ? { kind: 'present', commitSha: target } : { kind: 'absent' }),
    create: async (repository, tag, sha) => {
      assert.deepEqual([repository, tag, sha], [release.repository, release.tag, release.commitSha]);
      writes += 1;
      target = sha;
    },
  };
  assert.deepEqual(await commitReleaseTag(release, tags), { status: 'tagged', release });
  assert.deepEqual(await commitReleaseTag(release, tags), { status: 'already_tagged', release });
  assert.equal(writes, 1);
});

test('a concurrent different target blocks without a second write', async () => {
  let writes = 0;
  const tags: PipelineTags = {
    observe: async () => (writes ? { kind: 'present', commitSha: 'c'.repeat(40) } : { kind: 'absent' }),
    create: async () => {
      writes += 1;
      throw new Error('conflicting ref');
    },
  };
  assert.deepEqual(await commitReleaseTag(release, tags), { status: 'blocked', reason: 'tag_conflict' });
  assert.equal(writes, 1);
});

test('an uncertain response reconciles only with an independently observed exact ref', async () => {
  for (const observed of [false, true]) {
    let writes = 0;
    const tags: PipelineTags = {
      observe: async () =>
        writes && observed ? { kind: 'present', commitSha: release.commitSha } : { kind: 'absent' },
      create: async () => {
        writes += 1;
        throw new Error('connection lost');
      },
    };
    assert.deepEqual(
      await commitReleaseTag(release, tags),
      observed ? { status: 'already_tagged', release } : { status: 'blocked', reason: 'tag_unverified' },
    );
    assert.equal(writes, 1);
  }
});
