import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../tools/rc-plan-journal.ts', import.meta.url));
const sha = 'a'.repeat(40);
const digest = 'sha256:' + 'b'.repeat(64);
const plan = { status: 'planned', repository: 'team/app', tag: 'v1.2.3-rc.9', sourceSha: sha, artifactDigest: digest };
const otherDigest = 'sha256:' + 'c'.repeat(64);

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-rc-plan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function run(command: string, directory: string, input: unknown = plan) {
  const result = spawnSync(process.execPath, [cli, command, directory], {
    input: JSON.stringify(input),
    encoding: 'utf8',
  });
  assert.equal(result.stderr, '');
  return { code: result.status, ...JSON.parse(result.stdout) };
}

const blocked = (reason: string) => ({ code: 1, status: 'blocked', reason });

test('an explicit record survives process restart, and a check does not create an entry', async (t) => {
  const dir = await fixture(t);
  assert.deepEqual(run('check', dir), { code: 0, status: 'not_recorded' });
  assert.deepEqual(await readdir(dir), []);
  assert.deepEqual(run('record', dir), { code: 0, status: 'recorded' });
  const [file] = await readdir(dir);
  const bytes = await readFile(join(dir, file), 'utf8');
  assert.equal((await stat(join(dir, file))).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(bytes), {
    version: 1,
    repository: plan.repository,
    tag: plan.tag,
    sourceSha: sha,
    artifactDigest: digest,
  });
  assert.deepEqual(run('check', dir), { code: 0, status: 'already_recorded' });
  assert.deepEqual(run('record', dir, { ...plan, repository: 'Team/App' }), { code: 0, status: 'already_recorded' });
  assert.deepEqual(await readdir(dir), [file]);
  assert.equal(await readFile(join(dir, file), 'utf8'), bytes);
});

test('same repo and tag cannot move to another commit or image; another repository can use that tag', async (t) => {
  const dir = await fixture(t);
  assert.equal(run('record', dir).status, 'recorded');
  assert.deepEqual(run('check', dir, { ...plan, artifactDigest: otherDigest }), blocked('tag_conflict'));
  assert.deepEqual(run('record', dir, { ...plan, artifactDigest: otherDigest }), blocked('tag_conflict'));
  assert.deepEqual(run('record', dir, { ...plan, sourceSha: 'b'.repeat(40) }), blocked('tag_conflict'));
  assert.equal(run('record', dir, { ...plan, repository: 'team/other' }).status, 'recorded');
  assert.equal(run('check', dir).status, 'already_recorded');
});

function concurrentRecord(directory: string, input: unknown) {
  return new Promise<{ code: number | null; status: string; reason?: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'record', directory]);
    let output = '';
    let errors = '';
    child.stdout.setEncoding('utf8').on('data', (data) => (output += data));
    child.stderr.setEncoding('utf8').on('data', (data) => (errors += data));
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        assert.equal(errors, '');
        resolve({ code, ...JSON.parse(output) });
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(input));
  });
}

test('concurrent processes commit one immutable entry and reject the other artifact', async (t) => {
  const dir = await fixture(t);
  const contender = { ...plan, artifactDigest: otherDigest };
  const results = await Promise.all([concurrentRecord(dir, plan), concurrentRecord(dir, contender)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['blocked', 'recorded']);
  const winner = results[0].status === 'recorded' ? plan : contender;
  assert.deepEqual(
    results.find(({ status }) => status === 'blocked'),
    blocked('tag_conflict'),
  );
  assert.equal(run('check', dir, winner).status, 'already_recorded');
  assert.equal((await readdir(dir)).length, 1);
});

test('an interrupted temp write does not count as a plan, and corrupt final entries cannot be replaced', async (t) => {
  const dir = await fixture(t);
  await writeFile(join(dir, '.interrupted.tmp'), '{"version":');
  assert.deepEqual(run('check', dir), { code: 0, status: 'not_recorded' });
  assert.equal(run('record', dir).status, 'recorded');
  const file = join(dir, (await readdir(dir)).find((name) => name.endsWith('.json'))!);
  await writeFile(file, '{"version":2}');
  assert.deepEqual(run('record', dir), blocked('invalid_journal_entry'));
  assert.equal(await readFile(file, 'utf8'), '{"version":2}');
});

test('malformed proposals and missing journals do not write files', async (t) => {
  const dir = await fixture(t);
  assert.deepEqual(run('record', dir, { ...plan, status: 'blocked' }), blocked('invalid_plan'));
  assert.deepEqual(run('record', dir, { ...plan, tag: '../v1' }), blocked('invalid_plan'));
  assert.deepEqual(run('record', join(dir, 'absent')), blocked('journal_unavailable'));
  assert.deepEqual(await readdir(dir), []);
});

test('the journal accepts the exact output from the offline planner', async (t) => {
  const dir = await fixture(t);
  const oldTag = 'v1.2.3-rc.8';
  const required = { publisher: 'forgejo-actions', name: 'ci/test' };
  const planner = fileURLToPath(new URL('../tools/rc-dry-run.ts', import.meta.url));
  const result = spawnSync(process.execPath, [planner], {
    encoding: 'utf8',
    input: JSON.stringify({
      policy: {
        repository: plan.repository,
        defaultBranch: 'main',
        revision: 'v1',
        tagPattern: 'v{version}',
        prereleaseIdentifier: 'rc',
        requiredChecks: [required],
      },
      candidate: { repository: plan.repository, sourceSha: sha, policyRevision: 'v1', previousTag: oldTag },
      observed: {
        repository: plan.repository,
        defaultBranch: 'main',
        headSha: sha,
        artifact: { headSha: sha, digest },
        tagsComplete: true,
        tags: [oldTag],
        checksComplete: true,
        checks: [{ ...required, headSha: sha, conclusion: 'success' }],
        recordedPlanKeys: [],
        activeReleaseRepos: [],
      },
    }),
  });
  assert.equal(result.status, 0, result.stdout);
  const proposal = JSON.parse(result.stdout);
  assert.equal(proposal.tag, plan.tag);
  assert.equal(run('record', dir, proposal).status, 'recorded');
  assert.equal(run('check', dir, plan).status, 'already_recorded');
});
