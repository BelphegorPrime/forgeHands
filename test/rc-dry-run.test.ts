import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { JobStore, LEDGER_VERSION } from '../src/store/jobs.ts';
import type { JobStatus, NewJob } from '../src/types.ts';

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

function run(input: unknown, ...args: string[]) {
  const process = spawnSync(processPath, [cli, ...args], { input: JSON.stringify(input), encoding: 'utf8' });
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

test('dry-run rejects proposals whose rendered tag the local journal cannot record', () => {
  for (const prefix of ['release/', 'r'.repeat(129)]) {
    const input = fixture();
    input.policy.tagPattern = prefix + '{version}';
    input.candidate.previousTag = prefix + '1.2.3-rc.8';
    input.observed.tags = [input.candidate.previousTag];
    assert.deepEqual(run(input), {
      code: 1,
      result: { status: 'blocked', reason: 'unrecordable_plan' },
    });
  }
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

async function setupLedger(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-rc-ledger-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'jobs.json');
}

const releaseJob = (repo: string, issue: number, status: JobStatus, admitted = true): NewJob => ({
  key: repo + '#' + issue + ':ai:release',
  label: 'ai:release',
  event: {
    type: 'issues.labeled',
    source: 'forgejo',
    label: 'ai:release',
    repository: { full_name: repo, clone_url: null, html_url: null, default_branch: 'main' },
    issue: { number: issue, title: 'Release rehearsal', body: '', html_url: null, comments: 0, labels: ['ai:release'] },
    sender: { login: 'operator' },
  },
  status,
  created: 1000,
  releaseAuthorization: admitted
    ? { repository: repo, issue, label: 'ai:release', login: 'operator', deliveryId: 'native-' + issue }
    : undefined,
});

const blocked = (reason: string) => ({ code: 1, result: { status: 'blocked', reason } });

test('ledger mode blocks waiting, queued and running releases in the same repository without modifying the store', async (t) => {
  const file = await setupLedger(t);
  for (const status of ['waiting', 'queued', 'running'] as const) {
    const store = new JobStore(file);
    store.add(releaseJob(repository.toUpperCase(), 10, status));
    await store.persist(1000);
    const before = await readFile(file, 'utf8');
    assert.deepEqual(run(fixture(), '--job-ledger', file), blocked('release_active'));
    assert.equal(await readFile(file, 'utf8'), before);
  }
});

test('other repositories, completed jobs and regular queues do not turn missing plan history into empty history', async (t) => {
  const file = await setupLedger(t);
  const store = new JobStore(file);
  store.add(releaseJob(repository, 10, 'done'));
  store.add(releaseJob('team/other', 11, 'running'));
  store.add(releaseJob(repository, 12, 'queued', false));
  await store.persist(1000);
  const input = fixture();
  // Stdin does not get to assert history completeness when the persisted-store mode has been selected.
  input.observed.recordedPlanKeys.push(run(input).result.key);
  assert.deepEqual(run(input, '--job-ledger', file), blocked('incomplete_history'));
  await new JobStore(file).persist(1000);
  assert.deepEqual(run(fixture(), '--job-ledger', file), blocked('incomplete_history'));
});

test('missing, corrupt, unsupported and ambiguous job ledgers block without leaking the file path', async (t) => {
  const file = await setupLedger(t);
  assert.deepEqual(run(fixture(), '--job-ledger', file), blocked('unreadable_job_ledger'));
  await writeFile(file, '{invalid');
  assert.deepEqual(run(fixture(), '--job-ledger', file), blocked('unreadable_job_ledger'));
  const good = { ...releaseJob(repository, 10, 'running'), id: 'job-10' };
  const broken = { ...good, releaseAuthorization: { ...good.releaseAuthorization, issue: 99 } };
  for (const value of [
    { version: LEDGER_VERSION + 1, jobs: [] },
    { version: LEDGER_VERSION, jobs: [good, good] },
    { version: LEDGER_VERSION, jobs: [broken] },
  ]) {
    await writeFile(file, JSON.stringify(value));
    assert.deepEqual(run(fixture(), '--job-ledger', file), blocked('invalid_job_ledger'));
  }
  assert.deepEqual(run(fixture(), '--job-ledger'), blocked('invalid_arguments'));
});

const journalCli = fileURLToPath(new URL('../tools/rc-plan-journal.ts', import.meta.url));

async function setupJointHistory(t: TestContext, active = false) {
  const ledger = await setupLedger(t);
  const journal = join(dirname(ledger), 'rc-plans');
  await mkdir(journal);
  const store = new JobStore(ledger);
  if (active) store.add(releaseJob(repository, 10, 'running'));
  await store.persist(1000);
  return { ledger, journal };
}

function recordProposal(journal: string, plan: unknown) {
  const saved = spawnSync(processPath, [journalCli, 'record', journal], {
    input: JSON.stringify(plan),
    encoding: 'utf8',
  });
  assert.equal(saved.stderr, '');
  assert.equal(saved.status, 0, saved.stdout);
  assert.deepEqual(JSON.parse(saved.stdout), { status: 'recorded' });
}

test('joint lookup is read-only and an existing journal entry proves the same plan after restart', async (t) => {
  const { ledger, journal } = await setupJointHistory(t);
  const input = fixture();
  const proposal = run(input).result;
  input.observed.recordedPlanKeys.push(proposal.key);
  assert.deepEqual(run(input, '--job-ledger', ledger, '--plan-journal', journal), blocked('incomplete_history'));
  assert.deepEqual(await readdir(journal), []);
  recordProposal(journal, proposal);
  const [file] = await readdir(journal);
  const entry = join(journal, file);
  const before = await Promise.all([readFile(ledger, 'utf8'), readFile(entry, 'utf8')]);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(run(fixture(), '--plan-journal', journal, '--job-ledger', ledger), {
      code: 0,
      result: { status: 'already_planned', key: proposal.key },
    });
  }
  assert.deepEqual(await Promise.all([readFile(ledger, 'utf8'), readFile(entry, 'utf8')]), before);
  assert.deepEqual(await readdir(journal), [file]);
});

test('joint lookup rejects a different image, and a live job takes precedence over a recorded match', async (t) => {
  const idle = await setupJointHistory(t);
  const busy = await setupJointHistory(t, true);
  const input = fixture();
  const proposal = run(input).result;
  recordProposal(idle.journal, { ...proposal, artifactDigest: 'sha256:' + 'e'.repeat(64) });
  assert.deepEqual(run(input, '--job-ledger', idle.ledger, '--plan-journal', idle.journal), blocked('tag_conflict'));
  recordProposal(busy.journal, proposal);
  assert.deepEqual(run(input, '--job-ledger', busy.ledger, '--plan-journal', busy.journal), blocked('release_active'));
});

test('bad or missing local evidence and incomplete arguments still fail closed in joint mode', async (t) => {
  const { ledger, journal } = await setupJointHistory(t);
  const input = fixture();
  assert.deepEqual(run(input, '--plan-journal', journal), blocked('invalid_arguments'));
  assert.deepEqual(
    run(input, '--job-ledger', ledger, '--plan-journal', journal, '--job-ledger', ledger),
    blocked('invalid_arguments'),
  );
  assert.deepEqual(
    run(input, '--job-ledger', ledger, '--plan-journal', join(journal, 'absent')),
    blocked('journal_unavailable'),
  );
  const proposal = run(input).result;
  recordProposal(journal, proposal);
  const [file] = await readdir(journal);
  await writeFile(join(journal, file), '{"version":2}');
  assert.deepEqual(run(input, '--job-ledger', ledger, '--plan-journal', journal), blocked('invalid_journal_entry'));
  await writeFile(ledger, '{corrupt');
  assert.deepEqual(run(input, '--job-ledger', ledger, '--plan-journal', journal), blocked('unreadable_job_ledger'));
});

test('proposal trigger batches ordinary changes, including at the exact window boundary', async (t) => {
  const file = await setupLedger(t);
  const input = fixture();
  const signals = {
    repository,
    headSha: head,
    manualRequest: false,
    releaseRelevantChanges: true,
    releaseEpicClosed: false,
    openRc: false,
    asOf: 999,
    nextWindowAt: 1000,
  };
  const proposal = run(input);
  const check = async (overrides = {}) => {
    const bytes = JSON.stringify({ ...signals, ...overrides });
    await writeFile(file, bytes);
    const result = run(input, '--proposal-trigger', file);
    assert.equal(await readFile(file, 'utf8'), bytes);
    return result;
  };

  assert.deepEqual(await check(), { code: 0, result: { status: 'not_due', reason: 'waiting_for_window' } });
  assert.deepEqual(await check({ asOf: 1000 }), proposal);
  assert.deepEqual(await check({ releaseEpicClosed: true }), proposal);
  assert.deepEqual(await check({ releaseRelevantChanges: false, releaseEpicClosed: true, asOf: 1000 }), {
    code: 0,
    result: { status: 'not_due', reason: 'no_release_relevant_changes' },
  });
  assert.deepEqual(await check({ manualRequest: true, releaseRelevantChanges: false }), proposal);
  assert.deepEqual(await check({ manualRequest: true, openRc: true }), blocked('open_rc'));
  assert.deepEqual(
    await check({ manualRequest: true, repository: 'team/wrong' }),
    blocked('proposal_trigger_mismatch'),
  );
  assert.deepEqual(await check({ manualRequest: true, headSha: old }), blocked('proposal_trigger_mismatch'));
  assert.deepEqual(await check({ openRc: null }), blocked('invalid_proposal_trigger'));

  await writeFile(file, JSON.stringify({ ...signals, manualRequest: true }));
  input.observed.artifact.headSha = old;
  assert.deepEqual(run(input, '--proposal-trigger', file), blocked('unverified_artifact'));
  input.observed.artifact.headSha = head;
  input.observed.activeReleaseRepos = [repository];
  assert.deepEqual(run(input, '--proposal-trigger', file), blocked('release_active'));
});
