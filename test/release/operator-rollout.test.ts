// @ts-nocheck -- the fakes implement only the forge calls the rollout read uses.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ArtifactWatch } from '#src/release/artifact-watch.js';
import { observeRollout } from '#src/release/operator-rollout.js';
import { TicketJournal } from '#src/release/ticket-journal.js';
import { JobStore } from '#src/store/jobs.js';

const srcSha = 'a'.repeat(40);
const mergeSha = 'b'.repeat(40);
const headSha = 'c'.repeat(40);
const quiet = { error() {}, log() {} };
const publisher = 'forgehands-bridge';
const context = 'forgehands/gitops-deployment';
const infra = 'team/infra';
const artifactIdentity = 'ghcr.io/team/app@sha256:' + 'd'.repeat(64);

const settings = {
  tagPattern: 'v{version}',
  versionFiles: ['package.json'],
  changelogPath: 'CHANGELOG.md',
  prereleaseIdentifier: 'rc',
  requiredChecks: [],
  artifact: { kind: 'container', image: 'ghcr.io/team/app' },
  deployment: { repository: infra, file: 'deploy/app.yml', pinPattern: 'image: ghcr.io/team/app:{version}' },
  gitops: { statusPublisher: publisher },
};

// A release whose deployment proposal was opened: the state a merged proposal is observed from.
function proposed(overrides = {}) {
  return {
    state: 'deployment_proposed',
    repository: 'team/app',
    tag: 'v1.2.0-rc.1',
    commitSha: srcSha,
    version: '1.2.0-rc.1',
    pullRequest: 7,
    deployment: { repository: infra, pullRequest: 40, artifactIdentity },
    ...overrides,
  };
}

// A pull request of the deployment repository. The head sha is never the merge identity.
function pull(overrides = {}) {
  return {
    number: 40,
    state: 'closed',
    merged: true,
    merge_commit_sha: mergeSha,
    head: { ref: 'deploy/release/v1.2.0-rc.1', sha: headSha },
    base: { ref: 'master' },
    ...overrides,
  };
}

function statusEntry(overrides = {}) {
  return { context, status: 'success', creator: { login: publisher }, ...overrides };
}

function combined(statuses, overrides = {}) {
  return { state: 'success', total_count: statuses.length, sha: mergeSha, statuses, ...overrides };
}

// A deployment repository with the given pull request and combined status. Every call is recorded.
function infraForge({ pr = pull(), status = null, defaultBranch = 'master' } = {}) {
  const calls = [];
  const forge = {
    getRepository: async (repo) => {
      calls.push(['getRepository', repo]);
      return { full_name: repo, default_branch: defaultBranch };
    },
    getPull: async (repo, number) => {
      calls.push(['getPull', repo, number]);
      return typeof pr === 'function' ? pr() : pr;
    },
    riskCommitStatus: async (repo, sha) => {
      calls.push(['riskCommitStatus', repo, sha]);
      return typeof status === 'function' ? status() : status;
    },
  };
  return { forge, calls };
}

// The release state lives in the job ledger: a loaded store in a temporary folder.
async function journalLedger(t) {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-rollout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const jobs = new JobStore(join(dir, 'jobs.json'), quiet);
  await jobs.load();
  return { jobs };
}

async function writeProposal(journal, overrides = {}) {
  const row = proposed(overrides);
  await journal.write('default', row);
  return journal.read('default', row.repository, row.tag, row.commitSha);
}

test('a merged proposal whose publisher reports success for the merge commit records deployment_succeeded', async () => {
  const record = proposed();
  const { forge, calls } = infraForge({ status: combined([statusEntry()]) });
  assert.deepEqual(await observeRollout(forge, record, settings), {
    mergeSha,
    state: 'deployment_succeeded',
  });
  // The status is read at the merge commit, never at the head of the deployment branch.
  assert.deepEqual(calls.at(-1), ['riskCommitStatus', infra, mergeSha]);
});

test('a failure or error from the configured publisher records deployment_failed', async () => {
  for (const state of ['failure', 'error']) {
    const { forge } = infraForge({ status: combined([statusEntry({ status: state })]) });
    assert.deepEqual(
      await observeRollout(forge, proposed(), settings),
      { mergeSha, state: 'deployment_failed' },
      state,
    );
  }
});

test('a merge without any rollout status stays configuration_merged and never reads as success', async () => {
  const { forge } = infraForge({ status: null });
  assert.deepEqual(await observeRollout(forge, proposed(), settings), { mergeSha, state: 'configuration_merged' });
});

test('a pending rollout status keeps the merge at configuration_merged', async () => {
  const { forge } = infraForge({ status: combined([statusEntry({ status: 'pending' })]) });
  assert.deepEqual(await observeRollout(forge, proposed(), settings), { mergeSha, state: 'configuration_merged' });
});

test('a success from a login other than the configured publisher is not evidence', async () => {
  const { forge } = infraForge({ status: combined([statusEntry({ creator: { login: 'someone-else' } })]) });
  assert.deepEqual(await observeRollout(forge, proposed(), settings), { mergeSha, state: 'configuration_merged' });
});

test('a status whose context is not the exact rollout context is ignored', async () => {
  const { forge } = infraForge({
    status: combined([statusEntry({ context: 'forgehands/gitops-deployment-extra' })]),
  });
  assert.deepEqual(await observeRollout(forge, proposed(), settings), { mergeSha, state: 'configuration_merged' });
});

test('a combined status that names another commit is stale and leaves configuration_merged', async () => {
  const { forge } = infraForge({ status: combined([statusEntry()], { sha: headSha }) });
  assert.deepEqual(await observeRollout(forge, proposed(), settings), { mergeSha, state: 'configuration_merged' });
});

test('conflicting rollout entries for the merge commit leave configuration_merged', async () => {
  const { forge } = infraForge({
    status: combined([statusEntry({ status: 'success' }), statusEntry({ status: 'failure' })]),
  });
  assert.deepEqual(await observeRollout(forge, proposed(), settings), { mergeSha, state: 'configuration_merged' });
});

test('an incomplete status read (riskCommitStatus returns null) is not a success', async () => {
  const { forge } = infraForge({ status: () => null });
  assert.deepEqual(await observeRollout(forge, proposed(), settings), { mergeSha, state: 'configuration_merged' });
});

test('an unmerged proposal records nothing yet', async () => {
  const { forge, calls } = infraForge({
    pr: pull({ merged: false, merge_commit_sha: null }),
    status: combined([statusEntry()]),
  });
  assert.equal(await observeRollout(forge, proposed(), settings), undefined);
  assert.equal(
    calls.some(([name]) => name === 'riskCommitStatus'),
    false,
  );
});

test('a merge into a branch other than the default branch records nothing', async () => {
  const { forge } = infraForge({ pr: pull({ base: { ref: 'staging' } }), status: combined([statusEntry()]) });
  assert.equal(await observeRollout(forge, proposed(), settings), undefined);
});

test('a merge commit that is not a 40-hex sha records nothing', async () => {
  const { forge } = infraForge({ pr: pull({ merge_commit_sha: 'NOT-A-SHA' }), status: combined([statusEntry()]) });
  assert.equal(await observeRollout(forge, proposed(), settings), undefined);
});

test('a changed merge commit does not replace the recorded one', async () => {
  const recorded = proposed({
    deployment: {
      repository: infra,
      pullRequest: 40,
      artifactIdentity,
      observation: { mergeSha: 'e'.repeat(40), state: 'configuration_merged' },
    },
  });
  const { forge } = infraForge({ status: combined([statusEntry()]) });
  assert.equal(await observeRollout(forge, recorded, settings), undefined);
});

test('without gitops configuration nothing is observed and the forge is not read', async () => {
  const { forge, calls } = infraForge({ status: combined([statusEntry()]) });
  const { gitops: _, ...withoutGitops } = settings;
  assert.equal(await observeRollout(forge, proposed(), withoutGitops), undefined);
  assert.equal(calls.length, 0);
});

test('a proposal whose destination no longer matches the configured one records nothing', async () => {
  const { forge, calls } = infraForge({ status: combined([statusEntry()]) });
  const moved = proposed({ deployment: { repository: 'team/other', pullRequest: 40, artifactIdentity } });
  assert.equal(await observeRollout(forge, moved, settings), undefined);
  assert.equal(calls.length, 0);
});

test('a legacy proposal without an artifact identity records nothing', async () => {
  const { forge, calls } = infraForge({ status: combined([statusEntry()]) });
  const legacy = proposed({ deployment: { repository: infra, pullRequest: 40 } });
  assert.equal(await observeRollout(forge, legacy, settings), undefined);
  assert.equal(calls.length, 0);
});

test('the proposal watch records configuration_merged, then success, and survives a restart', async (t) => {
  const { jobs } = await journalLedger(t);
  const journal = new TicketJournal(jobs);
  await writeProposal(journal);
  let status = null;
  const { forge } = infraForge({ status: () => status });
  const watch = watchOf(journal, forge);

  await watch.pass();
  let record = await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha);
  assert.equal(record.state, 'deployment_proposed');
  assert.deepEqual(record.deployment.observation, { mergeSha, state: 'configuration_merged' });

  status = combined([statusEntry()]);
  await watch.pass();
  record = await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha);
  assert.deepEqual(record.deployment.observation, { mergeSha, state: 'deployment_succeeded' });

  // A restart reads the same ledger, and the terminal outcome is not polled again.
  const reloaded = new JobStore(jobs.file, quiet);
  await reloaded.load();
  const again = new TicketJournal(reloaded);
  assert.deepEqual(await again.deploymentProposals('default'), []);
  assert.equal(
    (await again.read('default', 'team/app', 'v1.2.0-rc.1', srcSha)).deployment.observation.state,
    'deployment_succeeded',
  );
});

test('a duplicate poll with unchanged evidence writes nothing new', async (t) => {
  const { jobs } = await journalLedger(t);
  const journal = new TicketJournal(jobs);
  await writeProposal(journal);
  const { forge } = infraForge({ status: combined([statusEntry({ status: 'failure' })]) });
  const watch = watchOf(journal, forge);
  await watch.pass();
  const before = await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha);
  await watch.pass();
  const after = await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha);
  assert.equal(after.updatedAt, before.updatedAt);
  assert.deepEqual(after.deployment.observation, { mergeSha, state: 'deployment_failed' });
});

test('a failed forge read is logged and leaves the record unchanged', async (t) => {
  const { jobs } = await journalLedger(t);
  const journal = new TicketJournal(jobs);
  await writeProposal(journal);
  const { forge } = infraForge({
    pr: () => {
      throw new Error('forge unavailable');
    },
  });
  const errors = [];
  const watch = watchOf(journal, forge, { logger: { error: (...args) => errors.push(args.join(' ')), log() {} } });
  assert.equal(await watch.pass(), 0);
  const record = await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha);
  assert.equal(record.deployment.observation, undefined);
  assert.ok(errors.some((line) => line.includes('forge unavailable')));
});

test('a dry-run destination is never read for a rollout', async (t) => {
  const { jobs } = await journalLedger(t);
  const journal = new TicketJournal(jobs);
  await writeProposal(journal);
  const { forge, calls } = infraForge({ status: combined([statusEntry()]) });
  const watch = watchOf(journal, forge, { dry: (repository) => repository === infra });
  await watch.pass();
  assert.equal(calls.length, 0);
  const record = await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha);
  assert.equal(record.deployment.observation, undefined);
});

test('a legacy proposal without an artifact identity is not polled', async (t) => {
  const { jobs } = await journalLedger(t);
  const journal = new TicketJournal(jobs);
  await writeProposal(journal, { deployment: { repository: infra, pullRequest: 40 } });
  const { forge, calls } = infraForge({ status: combined([statusEntry()]) });
  await watchOf(journal, forge).pass();
  assert.equal(calls.length, 0);
});

test('a configuration change that drops gitops stops the observation without a write', async (t) => {
  const { jobs } = await journalLedger(t);
  const journal = new TicketJournal(jobs);
  await writeProposal(journal);
  const { forge, calls } = infraForge({ status: combined([statusEntry()]) });
  const watch = watchOf(journal, forge, { settings: { ...settings, gitops: undefined } });
  await watch.pass();
  assert.equal(calls.length, 0);
  const record = await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha);
  assert.equal(record.deployment.observation, undefined);
});

// The watch is built with the same seams as the artifact watch tests; only the rollout settings differ.
function watchOf(journal, forge, overrides = {}) {
  return new ArtifactWatch({
    journal,
    instance: 'default',
    settingsOf: (repository) => (repository === 'team/app' ? (overrides.settings ?? settings) : undefined),
    forge,
    forgeUrl: 'https://forge.example',
    send: () => Promise.reject(new Error('the registry must not be read')),
    dry: overrides.dry ?? (() => false),
    handover: async () => true,
    logger: overrides.logger ?? quiet,
    now: () => Date.parse('2026-12-15T10:00:00Z'),
  });
}
