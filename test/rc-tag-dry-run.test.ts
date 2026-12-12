import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../tools/rc-tag-dry-run.ts', import.meta.url));
const repository = 'fixture/release';
const tag = 'v1.0.0-rc.9';
const headSha = 'a'.repeat(40);
const mergeSha = 'b'.repeat(40);
const fixture = () => ({
  approved: { repository, tag, tagPattern: 'v{version}', pullRequest: 71, headSha, mergeSha },
  observed: {
    repository,
    pullRequest: 71,
    headSha,
    mergeSha,
    merged: true,
    ci: { commitSha: mergeSha, requiredChecksGreen: true },
    tag: { name: tag, state: 'absent' } as { name: string; state: string; commitSha?: string },
  },
});

function run(input: unknown) {
  const child = spawnSync(process.execPath, [cli], { input: JSON.stringify(input), encoding: 'utf8' });
  assert.equal(child.stderr, '');
  return { code: child.status, result: JSON.parse(child.stdout) };
}

const blocked = (reason: string) => ({ code: 1, result: { status: 'blocked', reason } });

test('green exact merge proposes one tag identity and a repeat on that commit is already done', () => {
  const input = fixture();
  const identity = { repository, tag, commitSha: mergeSha };
  assert.deepEqual(run(input), { code: 0, result: { status: 'would_tag', ...identity } });
  assert.deepEqual(run(input), { code: 0, result: { status: 'would_tag', ...identity } });
  input.observed.tag = { name: tag, state: 'present', commitSha: mergeSha };
  assert.deepEqual(run(input), { code: 0, result: { status: 'already_tagged', ...identity } });
  input.observed.tag.commitSha = headSha;
  assert.deepEqual(run(input), blocked('tag_conflict'));
});

test('wrong PR, changed review head or unverified merge cannot request a tag', () => {
  for (const mismatch of [{ pullRequest: 72 }, { headSha: 'c'.repeat(40) }, { merged: false }, { mergeSha: headSha }]) {
    const input = fixture();
    Object.assign(input.observed, mismatch);
    assert.deepEqual(run(input), blocked('merge_not_verified'));
  }
});

test('CI on the PR head, red CI, unknown tag state and final versions fail closed', () => {
  const input = fixture();
  input.observed.ci.commitSha = headSha;
  assert.deepEqual(run(input), blocked('merge_ci_not_green'));
  input.observed.ci.commitSha = mergeSha;
  input.observed.ci.requiredChecksGreen = false;
  assert.deepEqual(run(input), blocked('merge_ci_not_green'));
  input.observed.ci.requiredChecksGreen = true;
  input.observed.tag.state = 'lookup_failed';
  assert.deepEqual(run(input), blocked('tag_state_unknown'));
  input.approved.tag = 'v1.0.0';
  assert.deepEqual(run(input), blocked('invalid_approval'));
});
