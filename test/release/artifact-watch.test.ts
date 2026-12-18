// @ts-nocheck -- the fakes implement only the forge and registry calls the wait uses.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ArtifactWatch } from '#src/release/artifact-watch.js';
import { TicketJournal } from '#src/release/ticket-journal.js';
import { handleTicketMerge, ticketForgeOf } from '#src/release/ticket-release.js';
import { JobStore } from '#src/store/jobs.js';
import { b64, infraForge } from '../helpers/deployment-fake.ts';

const srcSha = 'a'.repeat(40);
const minute = 60_000;
const t0 = Date.parse('2026-12-15T10:00:00Z');
const quiet = { error() {}, log() {} };
const manifest = Buffer.from('{"schemaVersion":2}');
const digest = 'sha256:' + createHash('sha256').update(manifest).digest('hex');
const tarball = Buffer.from('package');
const integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64');

const containerSettings = {
  tagPattern: 'v{version}',
  versionFiles: ['package.json'],
  changelogPath: 'CHANGELOG.md',
  prereleaseIdentifier: 'rc',
  requiredChecks: [],
  artifact: { kind: 'container', image: 'ghcr.io/team/app' },
  deployment: { repository: 'team/infra', file: 'deploy/app.yml', pinPattern: 'image: ghcr.io/team/app:{version}' },
};
const yaml = {
  path: 'deploy/app.yml',
  content: 'services:\n  app:\n    image: ghcr.io/team/app:1.1.0\n    user: node\n',
};

// A registry that holds the tags given (anonymous pulls, the digest header is the manifest's own digest).
function containerRegistry(tags) {
  const requests = [];
  const send = async (input) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    if (url.host !== 'ghcr.io') throw new Error('unexpected host');
    const tag = url.pathname.split('/manifests/')[1];
    if (!tags[tag]) return new Response('{}', { status: 404 });
    return new Response(manifest, { status: 200, headers: { 'docker-content-digest': tags[tag] } });
  };
  return { send, requests };
}

function nothing() {
  return Promise.reject(new Error('the registry must not be read'));
}

// The release ticket state lives in the job ledger: a loaded store in a temporary folder.
async function journalLedger(t) {
  const directory = await mkdtemp(join(tmpdir(), 'forgehands-wait-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const jobs = new JobStore(join(directory, 'jobs.json'), { error() {}, log() {} });
  await jobs.load();
  return jobs;
}

async function waitingRelease(journal, deadline = t0 + 60 * minute) {
  await journal.write('default', {
    state: 'awaiting_artifact',
    repository: 'team/app',
    tag: 'v1.2.0-rc.1',
    commitSha: srcSha,
    version: '1.2.0-rc.1',
    pullRequest: 7,
    deadline,
  });
}

function watchOf(journal, forge, overrides = {}) {
  const handovers = [];
  const watch = new ArtifactWatch({
    journal,
    instance: 'default',
    settingsOf: (repository) => (repository === 'team/app' ? containerSettings : undefined),
    forge,
    forgeUrl: 'https://forge.example',
    send: overrides.send ?? nothing,
    dry: () => overrides.dry ?? false,
    handover: async (repository, number, text, reason) => {
      handovers.push({ repository, number, text, reason });
      return true;
    },
    logger: quiet,
    now: overrides.now ?? (() => t0),
  });
  return { watch, handovers };
}

test('an artifact found under the second tag form proposes the deployment and links it on the release pull request', async (t) => {
  const jobs = await journalLedger(t);
  const journal = new TicketJournal(jobs);
  await waitingRelease(journal);
  const { forge, state } = infraForge(yaml);
  const registry = containerRegistry({ '1.2.0-rc.1': digest });
  const { watch, handovers } = watchOf(journal, forge, { send: registry.send });

  assert.equal(await watch.pass(), 1);
  assert.deepEqual(registry.requests, ['/v2/team/app/manifests/v1.2.0-rc.1', '/v2/team/app/manifests/1.2.0-rc.1']);
  const record = await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha);
  assert.equal(record.state, 'deployment_proposed');
  const evidence = {
    repository: 'team/infra',
    pullRequest: 40,
    artifactIdentity: 'ghcr.io/team/app@' + digest,
  };
  assert.deepEqual(record.deployment, evidence);
  const reloaded = new JobStore(jobs.file, quiet);
  await reloaded.load();
  assert.deepEqual(
    (await new TicketJournal(reloaded).read('default', 'team/app', 'v1.2.0-rc.1', srcSha)).deployment,
    evidence,
  );
  assert.equal(state.pulls.length, 1);
  assert.equal(state.pulls[0].title, 'feat(app): app v1.2.0-rc.1');
  const [repository, number, body] = state.comments[0];
  assert.deepEqual([repository, number], ['team/app', 7]);
  assert.match(body, /https:\/\/forge\.example\/team\/infra\/pulls\/40/);
  assert.doesNotMatch(body, /@/, 'the link comment names nobody');
  assert.deepEqual(handovers, []);
});

test('an existing matching deployment pull request is adopted with its artifact evidence and not opened again', async (t) => {
  const journal = new TicketJournal(await journalLedger(t));
  await waitingRelease(journal);
  const { forge, state } = infraForge(yaml);
  const registry = containerRegistry({ '1.2.0-rc.1': digest });
  await watchOf(journal, forge, { send: registry.send }).watch.pass();
  const proposalWrites = state.writes.filter(([name]) => name === 'writeFile' || name === 'createPull').length;

  // A fresh wait for the same release finds the existing pull request instead of opening a second one.
  await waitingRelease(journal);
  await watchOf(journal, forge, { send: registry.send }).watch.pass();
  const record = await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha);
  assert.equal(record.state, 'deployment_proposed');
  assert.deepEqual(record.deployment, {
    repository: 'team/infra',
    pullRequest: 40,
    artifactIdentity: 'ghcr.io/team/app@' + digest,
  });
  assert.equal(state.pulls.length, 1);
  assert.equal(state.writes.filter(([name]) => name === 'writeFile' || name === 'createPull').length, proposalWrites);
});

test('a missing artifact is looked at until the deadline, then the release is handed to the human', async (t) => {
  const journal = new TicketJournal(await journalLedger(t));
  await waitingRelease(journal);
  const { forge, state } = infraForge(yaml);
  let now = t0 + minute;
  const registry = containerRegistry({});
  const { watch, handovers } = watchOf(journal, forge, { send: registry.send, now: () => now });

  await watch.pass();
  assert.equal((await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha)).state, 'awaiting_artifact');
  assert.deepEqual(handovers, []);

  now = t0 + 61 * minute;
  await watch.pass();
  const record = await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha);
  assert.equal(record.state, 'artifact_timeout');
  assert.equal(record.reason, 'artifact_missing');
  assert.deepEqual(state.pulls, []);
  assert.equal(handovers.length, 1);
  assert.equal(handovers[0].reason, 'artifact_timeout');
  assert.equal(handovers[0].number, 7);
  assert.match(handovers[0].text, /did not appear in time/);
});

test('a restart continues the same wait from the journal, with the same deadline', async (t) => {
  const jobs = await journalLedger(t);
  const first = new TicketJournal(jobs);
  await waitingRelease(first);
  const { forge, state } = infraForge(yaml);
  await watchOf(first, forge, { send: containerRegistry({}).send, now: () => t0 + minute }).watch.pass();

  const reloaded = new JobStore(jobs.file, { error() {}, log() {} });
  await reloaded.load();
  const afterRestart = new TicketJournal(reloaded);
  const registry = containerRegistry({ '1.2.0-rc.1': digest });
  const { watch } = watchOf(afterRestart, forge, { send: registry.send, now: () => t0 + 5 * minute });
  await watch.pass();
  const record = await afterRestart.read('default', 'team/app', 'v1.2.0-rc.1', srcSha);
  assert.equal(record.state, 'deployment_proposed');
  assert.equal(record.deadline, t0 + 60 * minute);
  assert.deepEqual(record.deployment, {
    repository: 'team/infra',
    pullRequest: 40,
    artifactIdentity: 'ghcr.io/team/app@' + digest,
  });
  assert.equal(state.pulls.length, 1);
});

test('a mismatched artifact blocks the deployment at once and hands the release over', async (t) => {
  const journal = new TicketJournal(await journalLedger(t));
  await waitingRelease(journal);
  const { forge, state } = infraForge(yaml);
  const registry = containerRegistry({ '1.2.0-rc.1': 'sha256:' + 'c'.repeat(64) });
  const { watch, handovers } = watchOf(journal, forge, { send: registry.send, now: () => t0 + minute });

  await watch.pass();
  const record = await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha);
  assert.equal(record.state, 'artifact_mismatch');
  assert.equal(record.reason, 'digest_mismatch');
  assert.deepEqual(state.pulls, []);
  assert.equal(handovers[0].reason, 'artifact_mismatch');
});

test('a deployment whose pin line is not found is handed over with its reason, and the release is not changed', async (t) => {
  const journal = new TicketJournal(await journalLedger(t));
  await waitingRelease(journal);
  const { forge, state } = infraForge({ path: 'deploy/app.yml', content: 'services:\n  app:\n    user: node\n' });
  const registry = containerRegistry({ '1.2.0-rc.1': digest });
  const { watch, handovers } = watchOf(journal, forge, { send: registry.send, now: () => t0 + minute });

  await watch.pass();
  const record = await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha);
  assert.equal(record.state, 'deployment_blocked');
  assert.equal(record.reason, 'deployment_pin_missing_or_ambiguous');
  assert.equal(record.deployment, undefined);
  assert.deepEqual(state.writes, []);
  assert.equal(handovers[0].reason, 'deployment_blocked');
});

test('a dry run reads no registry and writes nothing while a release waits', async (t) => {
  const journal = new TicketJournal(await journalLedger(t));
  await waitingRelease(journal, t0);
  const { forge, state } = infraForge(yaml);
  const { watch, handovers } = watchOf(journal, forge, { send: nothing, dry: true, now: () => t0 + minute });

  assert.equal(await watch.pass(), 0);
  const record = await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha);
  assert.equal(record.state, 'awaiting_artifact');
  assert.equal(record.deployment, undefined);
  assert.deepEqual(state.writes, []);
  assert.deepEqual(handovers, []);
});

test('a release with an artifact check waits in awaiting_artifact for its timeout, and one without is released', async (t) => {
  const journal = new TicketJournal(await journalLedger(t));
  const notes = [];
  let released = null;
  const tags = new Map();
  const sourceForge = ticketForgeOf({
    getRepository: async () => ({ default_branch: 'master' }),
    readFile: async (_repo, path) =>
      path === 'package.json'
        ? { sha: 'p', content: b64('{"version":"1.2.0-rc.1"}') }
        : path === 'CHANGELOG.md'
          ? { sha: 'c', content: b64('## 1.2.0-rc.1\n\n- Fixes\n') }
          : null,
    listTags: async () => [],
    commitStatusPage: async () => ({ body: { statuses: [] }, total: '0', next: false }),
    labelsOf: async () => [],
    tagCommit: async (_repo, tag) => tags.get(tag) ?? null,
    createTag: async (_repo, tag, commitSha) => {
      tags.set(tag, commitSha);
    },
    releaseByTag: async () => released,
    createRelease: async (_repo, input) => {
      released = { tag_name: input.tag, draft: false };
    },
    addComment: async (_repo, number, body) => notes.push([number, body]),
    closeIssue: async () => {},
  });
  const merge = (mergeCommitSha) => ({
    repository: 'team/app',
    pullRequest: 7,
    baseRef: 'master',
    mergeCommitSha,
    labels: ['release'],
    merger: 'marcel',
    closingIssues: [],
  });
  const run = (settings, sha = srcSha) =>
    handleTicketMerge({
      merge: merge(sha),
      settings,
      labels: { releaseLabel: 'release', hotfixLabel: 'hotfix' },
      releaseAllowedSenders: new Set(['marcel']),
      allowedSenders: null,
      forge: sourceForge,
      journal,
      instance: 'default',
      dry: false,
      logger: quiet,
      now: () => t0,
    });

  const base = {
    tagPattern: 'v{version}',
    versionFiles: ['package.json'],
    changelogPath: 'CHANGELOG.md',
    prereleaseIdentifier: 'rc',
    requiredChecks: [],
  };
  assert.equal(
    (await run({ ...base, artifact: { kind: 'container', image: 'ghcr.io/team/app', timeoutMinutes: 90 } })).status,
    'released',
  );
  const waiting = await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha);
  assert.equal(waiting.state, 'awaiting_artifact');
  assert.equal(waiting.deadline, t0 + 90 * minute);
  assert.equal(waiting.pullRequest, 7);
  assert.equal(waiting.version, '1.2.0-rc.1');

  // The same merge replayed while the artifact is awaited changes nothing and does not reset the deadline.
  assert.equal(
    (await run({ ...base, artifact: { kind: 'container', image: 'ghcr.io/team/app' } })).status,
    'already_released',
  );
  assert.equal((await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha)).deadline, t0 + 90 * minute);

  // A repository without an artifact check is released at once: nothing waits.
  const plain = 'b'.repeat(40);
  tags.clear();
  released = null;
  assert.equal((await run({ ...base }, plain)).status, 'released');
  assert.equal((await journal.read('default', 'team/app', 'v1.2.0-rc.1', plain)).state, 'released');
  assert.ok(notes.length >= 2);
});

test('an npm package is found under its version when its tarball hashes to the integrity the registry names', async (t) => {
  const journal = new TicketJournal(await journalLedger(t));
  await waitingRelease(journal);
  const env = { path: 'deploy/app.env', content: 'APP_VERSION=1.1.0\n' };
  const { forge, state } = infraForge(env);
  const send = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('.tgz')) return new Response(tarball);
    if (url.pathname.endsWith('/1.2.0-rc.1')) {
      return Response.json({
        name: '@team/app',
        version: '1.2.0-rc.1',
        dist: { integrity, tarball: 'https://registry.example/@team/app/-/app-1.2.0-rc.1.tgz' },
      });
    }
    return new Response('{}', { status: 404 });
  };
  const npm = {
    ...containerSettings,
    artifact: { kind: 'npm', package: '@team/app', registry: 'https://registry.example' },
    deployment: { repository: 'team/infra', file: 'deploy/app.env', pinPattern: 'APP_VERSION={version}' },
  };
  const handovers = [];
  const watch = new ArtifactWatch({
    journal,
    instance: 'default',
    settingsOf: () => npm,
    forge,
    forgeUrl: 'https://forge.example',
    send,
    dry: () => false,
    handover: async (...args) => handovers.push(args),
    logger: quiet,
    now: () => t0 + minute,
  });
  await watch.pass();
  const record = await journal.read('default', 'team/app', 'v1.2.0-rc.1', srcSha);
  assert.equal(record.state, 'deployment_proposed');
  assert.deepEqual(record.deployment, {
    repository: 'team/infra',
    pullRequest: 40,
    artifactIdentity: '@team/app@1.2.0-rc.1 (' + integrity + ')',
  });
  assert.equal(state.writes.filter(([name]) => name === 'createPull').length, 1);
  assert.equal(state.pulls[0].title, 'feat(app): app v1.2.0-rc.1');
  assert.deepEqual(handovers, []);
});
