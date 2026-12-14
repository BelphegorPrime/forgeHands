import assert from 'node:assert/strict';
import test from 'node:test';
import { buildHotfixPatchFiles } from '../../../src/release/hotfix/patch-files.ts';

const binding = {
  origin: 'https://forge.example',
  repository: 'marcel/forgehands',
  issue: 16,
  commentId: 99,
  authorizedBy: 'marcel',
  branch: 'release/1.2',
  baseSha: 'a'.repeat(40),
  baseTag: 'v1.2.3',
  nextVersion: '1.2.4',
};
const baseFiles = new Map([
  ['package.json', JSON.stringify({ version: '1.2.3', scripts: { test: 'node --test' } }, null, 2) + '\n'],
  ['package-lock.json', JSON.stringify({ version: '1.2.3', packages: { '': { version: '1.2.3' } } }, null, 2) + '\n'],
  ['openapi.yaml', 'openapi: 3.2.0\ninfo:\n  version: 1.2.3\n'],
  ['CHANGELOG.md', '# Changes\n\n## 1.2.3\n\n- Older patch.\n'],
]);
const fixCommits = [{ sha: 'b'.repeat(40), subject: 'Fix bug [with data](https://example.invalid)' }];
const exact = { binding, baseFiles, fixCommits };

test('hotfix notes and release files reproduce exactly the next patch on the pinned stable line', () => {
  const result = buildHotfixPatchFiles(exact);
  assert.equal(result.status, 'planned');
  if (result.status !== 'planned') assert.fail();
  assert.equal(result.tag, 'v1.2.4');
  assert.deepEqual(JSON.parse(result.files['package.json']), { version: '1.2.4', scripts: { test: 'node --test' } });
  assert.deepEqual(JSON.parse(result.files['package-lock.json']), {
    version: '1.2.4',
    packages: { '': { version: '1.2.4' } },
  });
  assert.equal(result.files['openapi.yaml'], 'openapi: 3.2.0\ninfo:\n  version: 1.2.4\n');
  assert.match(result.files['CHANGELOG.md'], /## 1\.2\.4\n\n- b{12} Fix bug with data/);
  assert.doesNotMatch(result.files['CHANGELOG.md'], /\[|\]\(/);
  assert.deepEqual(buildHotfixPatchFiles(exact), result);
});

test('rejects a jump, another release branch, stale metadata and empty fix range', () => {
  for (const invalid of [{ nextVersion: '1.2.5' }, { branch: 'master' }, { baseTag: 'v1.2.3-rc.2' }]) {
    assert.deepEqual(buildHotfixPatchFiles({ ...exact, binding: { ...binding, ...invalid } }), {
      status: 'blocked',
      reason: 'invalid_hotfix_version_binding',
    });
  }
  const stale = new Map(baseFiles).set('openapi.yaml', 'openapi: 3.2.0\ninfo:\n  version: 2.0.0-rc.3\n');
  assert.deepEqual(buildHotfixPatchFiles({ ...exact, baseFiles: stale }), {
    status: 'blocked',
    reason: 'unsupported_or_stale_version_file',
  });
  assert.deepEqual(buildHotfixPatchFiles({ ...exact, fixCommits: [] }), {
    status: 'blocked',
    reason: 'no_release_relevant_changes',
  });
});
