import assert from 'node:assert/strict';
import test from 'node:test';
import { hotfixBaseFromBody, planHotfixBase, ticketBaseFromBody } from '#src/release/hotfix/base.js';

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

test('ticket base parser distinguishes absent, explicit canonical values and invalid declarations', () => {
  assert.deepEqual(ticketBaseFromBody('Fix the page.'), { kind: 'absent' });
  assert.deepEqual(ticketBaseFromBody('Base: release/1.0'), { kind: 'explicit', branch: 'release/1.0' });
  assert.deepEqual(ticketBaseFromBody('  base: release/12.34  '), { kind: 'explicit', branch: 'release/12.34' });
  assert.deepEqual(ticketBaseFromBody('BASE: v1.0.0'), { kind: 'explicit', branch: 'release/1.0' });
  assert.deepEqual(ticketBaseFromBody('Base: v12.34.56'), { kind: 'explicit', branch: 'release/12.34' });

  for (const body of [
    'Base:',
    'Base: main',
    'Base: master',
    'Base: refs/heads/release/1.0',
    'Base: refs/tags/v1.0.0',
    'Base: https://example.test/owner/repo/tree/release/1.0',
    'Base: v1.0.0-rc.1',
    'Base: v1.0.0+build.1',
    'Base: v1.0',
    'Base: release/01.0',
    'Base: release/1.0.0',
    'Base: release/1.0 trailing words',
    'Base: v1.0.0 trailing words',
  ])
    assert.deepEqual(ticketBaseFromBody(body), { kind: 'invalid' }, body);
});

test('ticket base parser ignores quoted Base lines in fences and block quotes', () => {
  assert.deepEqual(ticketBaseFromBody('```\nBase: release/1.0\n```\n\nFix page.'), { kind: 'absent' });
  assert.deepEqual(ticketBaseFromBody('~~~text\nBase: v1.0.0\n~~~'), { kind: 'absent' });
  assert.deepEqual(ticketBaseFromBody('> Base: release/1.0'), { kind: 'absent' });
  assert.deepEqual(ticketBaseFromBody('```\r\nBase: release/1.0\r\n```\r\n'), { kind: 'absent' });
  assert.deepEqual(ticketBaseFromBody('~~~\r\nBase: release/1.0\r\n~~~\r\n'), { kind: 'absent' });
  assert.deepEqual(ticketBaseFromBody('```text\nBase: release/1.0\n```\nBase: release/2.0'), {
    kind: 'explicit',
    branch: 'release/2.0',
  });
  assert.deepEqual(ticketBaseFromBody('~~~\nBase: release/1.0\n~~~\nBase: v2.3.4\n> Base: release/9.9'), {
    kind: 'explicit',
    branch: 'release/2.3',
  });
});

test('ticket base parser treats repeated Base directives as invalid even when identical', () => {
  assert.deepEqual(ticketBaseFromBody('Base: release/1.0\nBase: release/1.0'), { kind: 'invalid' });
  assert.deepEqual(ticketBaseFromBody('Base: v1.0.0\nBase: release/1.0'), { kind: 'invalid' });
  assert.deepEqual(ticketBaseFromBody('Base: release/1.0\nBase:'), { kind: 'invalid' });
});

test('legacy hotfix Base parser keeps raw values and its nullable contract', () => {
  assert.equal(hotfixBaseFromBody('No directive here.'), null);
  assert.equal(hotfixBaseFromBody('Base: v1.0.0'), 'v1.0.0');
  assert.equal(hotfixBaseFromBody('Base: release/1.0'), 'release/1.0');
  assert.equal(hotfixBaseFromBody('Base: main'), 'main');
  assert.equal(hotfixBaseFromBody('~~~\nBase: release/1.0\n~~~'), null);
  assert.equal(hotfixBaseFromBody('Base: release/1.0\nBase: release/1.0'), null);
  assert.equal(hotfixBaseFromBody('Base: release/1.0 trailing words'), null);
});
