import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../tools/rc-dry-run.ts', import.meta.url));
const repository = 'team/app';
const head = 'a'.repeat(40);
const old = 'b'.repeat(40);
const manifest = 'sha256:' + 'd'.repeat(64);

function fixture() {
  const requiredChecks = [
    { publisher: 'forgejo-actions', name: 'ci/test' },
    { publisher: 'github-actions', name: 'image/e2e' },
  ];
  return {
    policy: {
      repository,
      defaultBranch: 'main',
      revision: 'v1',
      tagPattern: 'v{version}',
      prereleaseIdentifier: 'rc',
      requiredChecks,
    },
    candidate: { repository, policyRevision: 'v1', sourceSha: head, previousTag: 'v1.2.3-rc.8' },
    observed: {
      repository,
      defaultBranch: 'main',
      headSha: head,
      checksComplete: true,
      checks: requiredChecks.map((check) => ({ ...check, headSha: head, conclusion: 'success' })),
      artifact: { headSha: head, digest: manifest },
      tagsComplete: true,
      tags: ['v1.2.2', 'v1.2.3-rc.8'],
      recordedPlanKeys: [] as string[],
      activeReleaseRepos: [] as string[],
    },
  };
}

function run(input: unknown) {
  const process = spawnSync(processPath, [cli], { input: JSON.stringify(input), encoding: 'utf8' });
  assert.equal(process.stderr, '');
  return { code: process.status, result: JSON.parse(process.stdout) };
}
const processPath = process.execPath;

test('dry-run CLI prints a proposed RC tied to the exact commit and tested manifest', () => {
  const raw = execFileSync(processPath, [cli], { input: JSON.stringify(fixture()), encoding: 'utf8' });
  const result = JSON.parse(raw);
  assert.match(result.key, /^[a-f0-9]{64}$/);
  assert.deepEqual(result, {
    status: 'planned',
    key: result.key,
    repository,
    sourceSha: head,
    policyRevision: 'v1',
    previousTag: 'v1.2.3-rc.8',
    version: '1.2.3-rc.9',
    tag: 'v1.2.3-rc.9',
    artifactDigest: manifest,
  });
});

test('dry-run blocks stale head or tags, wrong repositories, and changed policy', () => {
  const blocked = (data: unknown, reason: string) =>
    assert.deepEqual(run(data), { code: 1, result: { status: 'blocked', reason } });
  let input = fixture();
  input.observed.headSha = old;
  blocked(input, 'stale_head');
  input = fixture();
  input.observed.tags.push('v1.2.3-rc.9');
  blocked(input, 'stale_tags');
  input = fixture();
  input.candidate.repository = 'team/unconfigured';
  blocked(input, 'repository_not_opted_in');
  input = fixture();
  input.policy.revision = 'v2';
  blocked(input, 'policy_changed');
});

test('dry-run refuses missing exact-head checks, wrong publisher, conflicting conclusions and stale artifacts', () => {
  const blocked = (data: unknown, reason: string) =>
    assert.deepEqual(run(data), { code: 1, result: { status: 'blocked', reason } });
  let input = fixture();
  input.observed.checks[0].headSha = old;
  blocked(input, 'checks_not_green');
  input = fixture();
  input.observed.checks[1].publisher = 'not-our-ci';
  blocked(input, 'checks_not_green');
  input = fixture();
  input.observed.checks.push({ ...input.observed.checks[0], conclusion: 'pending' });
  blocked(input, 'checks_not_green');
  input = fixture();
  input.observed.checksComplete = false;
  blocked(input, 'incomplete_checks');
  input = fixture();
  input.observed.artifact.headSha = old;
  blocked(input, 'unverified_artifact');
  input = fixture();
  input.observed.tagsComplete = false;
  blocked(input, 'incomplete_tags');
});

test('separate CLI runs produce one identity and only active releases in the same repository block', () => {
  const input = fixture();
  const first = run(input);
  assert.equal(first.result.status, 'planned');
  assert.deepEqual(run(input), first);
  input.observed.activeReleaseRepos = ['team/other'];
  assert.deepEqual(run(input), first);
  input.observed.activeReleaseRepos.push(repository.toUpperCase());
  assert.deepEqual(run(input), { code: 1, result: { status: 'blocked', reason: 'release_active' } });
  input.observed.recordedPlanKeys.push(first.result.key);
  assert.deepEqual(run(input), { code: 0, result: { status: 'already_planned', key: first.result.key } });
});

test('Forgejo label snapshots are not candidate records', () => {
  const input = { ...fixture(), candidate: { action: 'label_updated', issue: { labels: [{ name: 'ai:release' }] } } };
  assert.deepEqual(run(input), { code: 1, result: { status: 'blocked', reason: 'repository_not_opted_in' } });
});
