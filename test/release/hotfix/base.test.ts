import assert from 'node:assert/strict';
import test from 'node:test';
import { hotfixBaseFromBody, planHotfixBase } from '../../../src/release/hotfix/base.ts';

const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
const c = 'c'.repeat(40);
const params = {
  authorizedHuman: true,
  refsComplete: true,
  base: 'v1.0.0',
  releases: [
    { tag: 'v1.0.0', commitSha: a, published: true },
    { tag: 'v1.0.3', commitSha: b, published: true },
    { tag: 'v1.0.4-rc.1', commitSha: c, published: true },
    { tag: 'v1.1.0', commitSha: c, published: true },
  ],
  observedBranch: { kind: 'absent' as const },
};

test('a hotfix release line uses its newest published stable patch, never default branch or the next RC', () => {
  assert.deepEqual(planHotfixBase(params), {
    status: 'planned',
    branch: 'release/1.0',
    baseTag: 'v1.0.3',
    baseSha: b,
    createBranch: true,
    nextVersion: '1.0.4',
  });
  const existing = planHotfixBase({
    ...params,
    base: 'release/1.0',
    observedBranch: {
      kind: 'present',
      branch: 'release/1.0',
      tip: c,
      verifiedAncestor: b,
    },
  });
  assert.equal(existing.status, 'planned');
  if (existing.status === 'planned') assert.deepEqual([existing.baseSha, existing.createBranch], [c, false]);
});

test('missing authorization, bad bases, incomplete release history and unrelated branch ancestry block hotfix admission', () => {
  for (const change of [
    { authorizedHuman: false },
    { base: 'master' },
    { base: 'v1.0.4-rc.1' },
    { base: 'v2.0.0' },
    { refsComplete: false },
    { observedBranch: { kind: 'unknown' as const } },
    { observedBranch: { kind: 'present' as const, branch: 'release/1.0', tip: c, verifiedAncestor: a } },
    { releases: [...params.releases, { tag: 'v1.0.4', commitSha: c, published: false }] },
  ])
    assert.equal(planHotfixBase({ ...params, ...change }).status, 'blocked');
});

test('a backtick fence ends only on its own character, and a backtick info string opens no fence', () => {
  // A line of tildes does not close a backtick block, so the Base line after it is still quoted text.
  assert.equal(hotfixBaseFromBody('```\nBase: release/1.0\n```~\nBase: release/2.0'), null);
  // The line with a backtick in its info string is inline code, so the Base line after it is visible.
  assert.equal(hotfixBaseFromBody('```a`b\nBase: release/1.0\n```'), 'release/1.0');
});

test('an explicit hotfix base cannot come from an example fence, quote or ambiguous declaration', () => {
  assert.equal(hotfixBaseFromBody('Fix page.\n\nBase: release/1.0'), 'release/1.0');
  assert.equal(hotfixBaseFromBody('~~~text\nBase: v1.0.0\n~~~\n> Base: v2.0.0\n'), null);
  assert.equal(hotfixBaseFromBody('Base: v1.0.0\nBase: release/1.0'), null);
  assert.equal(hotfixBaseFromBody('Base: release/1.0 trailing words'), null);
});
