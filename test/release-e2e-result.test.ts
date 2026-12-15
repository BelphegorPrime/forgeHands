// @ts-nocheck -- the fake forge implements only the calls the release and the report use.
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, readFile as readText, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { candidateGreenOf, recordCandidate, runIsGreen } from '../src/e2e/verdict.ts';
import { ReleaseE2eReport } from '../src/release/e2e-report.ts';
import { TicketJournal } from '../src/release/ticket-journal.ts';
import { candidateGate, handleTicketMerge, ticketForgeOf } from '../src/release/ticket-release.ts';
import { createStateFiles } from '../src/runtime/files.ts';
import { JobStore } from '../src/store/job-store.ts';
import { releasesStatus } from '../src/server/status/releases.ts';

const repo = 'owner/repo';
const sha = 'a'.repeat(40);
const oldSha = 'b'.repeat(40);
const quiet = { error() {}, log() {} };
const labels = { releaseLabel: 'release', hotfixLabel: 'hotfix' };
const settings = {
  tagPattern: 'v{version}',
  versionFiles: ['package.json'],
  changelogPath: 'CHANGELOG.md',
  prereleaseIdentifier: 'rc',
  requiredChecks: ['ci'],
};
const b64 = (text) => Buffer.from(text).toString('base64');

function merge(overrides = {}) {
  return {
    repository: repo,
    pullRequest: 7,
    baseRef: 'master',
    mergeCommitSha: sha,
    labels: ['release'],
    merger: 'marcel',
    closingIssues: [5],
    ...overrides,
  };
}

// A release at version 1.2.0 with the closing issue 5 carrying the release label; the older tag is 1.1.0.
function world(version = '1.2.0', extraTags = []) {
  const tags = new Map([['v1.1.0', oldSha]]);
  for (const tag of extraTags) tags.set(tag, oldSha);
  return {
    defaultBranch: 'master',
    files: new Map([
      [sha + ':package.json', JSON.stringify({ version })],
      [sha + ':CHANGELOG.md', '# Changes\n\n## ' + version + '\n\n- Fixes the thing\n\n## 1.1.0\n\n- Older\n'],
    ]),
    tags,
    releases: new Map(),
    statuses: [{ context: 'ci', status: 'success' }],
    issueLabels: new Map([[5, [{ name: 'release' }]]]),
    writes: [],
    comments: [],
    closed: [],
  };
}

function fakeForge(state) {
  return ticketForgeOf({
    getRepository: async () => ({ default_branch: state.defaultBranch }),
    readFile: async (_repo, path, ref) => {
      const text = state.files.get(ref + ':' + path);
      return text === undefined ? null : { sha: 'blob', content: b64(text) };
    },
    listTags: async () => [...state.tags.keys()],
    commitStatusPage: async () => ({
      body: { statuses: state.statuses },
      total: String(state.statuses.length),
      next: false,
    }),
    labelsOf: async (_repo, number) => (state.issueLabels.get(number) ?? []).map((name) => ({ name: name.name })),
    tagCommit: async (_repo, tag) => state.tags.get(tag) ?? null,
    createTag: async (_repo, tag, commitSha) => {
      state.writes.push(['createTag', tag, commitSha]);
      state.tags.set(tag, commitSha);
    },
    releaseByTag: async (_repo, tag) => state.releases.get(tag) ?? null,
    createRelease: async (_repo, input) => {
      state.writes.push(['createRelease', input.tag]);
      state.releases.set(input.tag, { tag_name: input.tag, draft: false });
    },
    addComment: async (_repo, number, body) => {
      state.writes.push(['addComment', number]);
      state.comments.push({ number, body });
    },
    closeIssue: async (_repo, number) => {
      state.writes.push(['closeIssue', number]);
      state.closed.push(number);
    },
  });
}

async function journalDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'forgehands-e2e-result-'));
  await chmod(directory, 0o700);
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

// One merged release through the real ticket flow, with the gate read from `greenOf` and refusals collected in `refused`.
async function release(
  t,
  state,
  { mergeOverrides = {}, greenOf, forgehandsRepository = repo.toLowerCase(), dry = false } = {},
) {
  const directory = await journalDirectory(t);
  const refused = [];
  const journal = new TicketJournal(directory);
  const result = await handleTicketMerge({
    merge: merge(mergeOverrides),
    settings,
    labels,
    releaseAllowedSenders: new Set(['marcel']),
    allowedSenders: null,
    forgehandsRepository,
    candidateGreen: greenOf,
    forge: fakeForge(state),
    journal,
    instance: 'default',
    dry,
    logger: quiet,
    refuse: async (refusedMerge, note) => refused.push({ pullRequest: refusedMerge.pullRequest, note }),
  });
  return { result, journal, directory, refused };
}

// A completed end-to-end run of ForgeHands at `version`: every scenario held unless `red` names one that failed.
function run(version, { red = null, error = null } = {}) {
  const names = ['delivery', 'release'];
  return {
    version,
    trigger: 'manual',
    started: 1,
    finished: 2,
    error,
    results: names.map((scenario) => ({
      scenario,
      ok: scenario !== red,
      failed_step: scenario === red ? 1 : null,
      reason: scenario === red ? 'step 1 did not hold' : null,
      cleanup: 'ok',
      cleanup_reason: null,
      cleanup_note: null,
      notes: null,
      started: 1,
      finished: 2,
    })),
  };
}

// The forge calls of the report: comments on the issue or the pull request, and a hand-over that is recorded but not sent.
function reportFake({ listed = [], failFirstComment = false } = {}) {
  const comments = [...listed];
  const calls = { addComment: [], handOver: [] };
  let failed = false;
  return {
    calls,
    forge: {
      addComment: async (repository, number, body, on) => {
        calls.addComment.push({ number, on });
        comments.push({ body });
        if (failFirstComment && !failed) {
          failed = true;
          throw new Error('connection reset');
        }
      },
      listComments: async () => comments,
    },
    handOver: async (target, text) => {
      calls.handOver.push({ target, text });
      comments.push({ body: text });
      return true;
    },
  };
}

function reporter(t, journal, directory, fake, overrides = {}) {
  return new ReleaseE2eReport({
    journal,
    instance: 'default',
    repository: repo.toLowerCase(),
    version: '1.2.0',
    latestRun: () => run('1.2.0'),
    forge: fake.forge,
    handOver: fake.handOver,
    dry: false,
    logger: quiet,
    ...overrides,
  });
}

test('a green end-to-end result comments once on the closing issue and hands over nothing', async (t) => {
  const state = world('1.2.0', ['v1.2.0-rc.1']);
  const { result, journal, directory } = await release(t, state, { greenOf: (v) => v === '1.2.0-rc.1' });
  assert.equal(result.status, 'released');
  const fake = reportFake();
  const report = reporter(t, journal, directory, fake);
  assert.equal(await report.pass(), 1);
  assert.equal(await report.pass(), 0, 'a second pass finds the result already sent');
  assert.deepEqual(fake.calls.addComment, [{ number: 5, on: 'issue' }]);
  assert.deepEqual(fake.calls.handOver, []);
  const record = await journal.read('default', repo, 'v1.2.0', sha);
  assert.deepEqual(record.endToEnd, { result: 'green', state: 'sent' });
});

test('a red end-to-end result comments the failed scenarios and hands over once', async (t) => {
  const state = world('1.2.0', ['v1.2.0-rc.1']);
  const { journal, directory } = await release(t, state, { greenOf: (v) => v === '1.2.0-rc.1' });
  const fake = reportFake();
  const report = reporter(t, journal, directory, fake, { latestRun: () => run('1.2.0', { red: 'release' }) });
  assert.equal(await report.pass(), 1);
  assert.equal(await report.pass(), 0);
  assert.equal(fake.calls.handOver.length, 1);
  assert.equal(fake.calls.handOver[0].target.number, 5);
  assert.equal(fake.calls.handOver[0].target.pullRequest, false);
  assert.match(fake.calls.handOver[0].text, /red/);
  assert.match(fake.calls.handOver[0].text, /Failed or inconclusive: release\./);
  assert.deepEqual(fake.calls.addComment, [], 'a red result is said once, in the hand-over');
  const record = await journal.read('default', repo, 'v1.2.0', sha);
  assert.deepEqual(record.endToEnd, { result: 'red', state: 'sent' });
});

test('a lost comment answer is read back by its marker and is not sent a second time', async (t) => {
  const state = world('1.2.0', ['v1.2.0-rc.1']);
  const { journal, directory } = await release(t, state, { greenOf: (v) => v === '1.2.0-rc.1' });
  const fake = reportFake({ failFirstComment: true });
  const report = reporter(t, journal, directory, fake);
  assert.equal(await report.pass(), 0, 'the failed send leaves the result for the next pass');
  const pending = await journal.read('default', repo, 'v1.2.0', sha);
  assert.deepEqual(pending.endToEnd, { result: 'green', state: 'sending' });
  // The comment was on the forge although its answer was lost: the next pass finds the marker and writes nothing.
  assert.equal(await report.pass(), 1);
  assert.equal(fake.calls.addComment.length, 1);
  const record = await journal.read('default', repo, 'v1.2.0', sha);
  assert.deepEqual(record.endToEnd, { result: 'green', state: 'sent' });
});

test('an end-to-end run of another version, or a release of another repository, reports nothing', async (t) => {
  const state = world('1.2.0', ['v1.2.0-rc.1']);
  const { journal, directory } = await release(t, state, { greenOf: (v) => v === '1.2.0-rc.1' });
  const fake = reportFake();
  assert.equal(await reporter(t, journal, directory, fake, { latestRun: () => run('1.2.1') }).pass(), 0);
  assert.equal(
    await reporter(t, journal, directory, fake, { latestRun: () => run('1.2.0', { error: 'queue' }) }).pass(),
    0,
  );
  assert.equal(await reporter(t, journal, directory, fake, { repository: 'owner/other' }).pass(), 0);
  assert.deepEqual(fake.calls.addComment, []);
  assert.deepEqual(fake.calls.handOver, []);
});

test('DRY_RUN reports the result of a release nowhere and records nothing', async (t) => {
  const state = world('1.2.0', ['v1.2.0-rc.1']);
  const { journal, directory } = await release(t, state, { greenOf: (v) => v === '1.2.0-rc.1' });
  const fake = reportFake();
  assert.equal(await reporter(t, journal, directory, fake, { dry: true }).pass(), 0);
  assert.deepEqual(fake.calls.addComment, []);
  const record = await journal.read('default', repo, 'v1.2.0', sha);
  assert.equal(record.endToEnd, undefined);
});

test('a final version with no green candidate is refused, names the missing run, and writes no tag', async (t) => {
  const state = world('1.2.0', ['v1.2.0-rc.1']);
  const { result, refused } = await release(t, state, { greenOf: () => undefined });
  assert.deepEqual(result, { status: 'blocked', reason: 'e2e_candidate_missing' });
  assert.equal(refused.length, 1);
  assert.equal(refused[0].pullRequest, 7);
  assert.match(refused[0].note, /1\.2\.0-rc\.1/);
  assert.match(refused[0].note, /missing from the ledger/);
  assert.deepEqual(state.writes, []);
});

test('a final version whose tagged candidates were never run is refused and names the version', async (t) => {
  const state = world('1.2.0');
  const { result, refused } = await release(t, state, { greenOf: () => undefined });
  assert.deepEqual(result, { status: 'blocked', reason: 'e2e_candidate_missing' });
  assert.match(refused[0].note, /no release candidate of 1\.2\.0 is tagged/);
  assert.deepEqual(state.writes, []);
});

test('a final version whose last candidate is red is refused, even when an earlier candidate is green', async (t) => {
  const state = world('1.2.0', ['v1.2.0-rc.1', 'v1.2.0-rc.2']);
  const { result, refused } = await release(t, state, {
    greenOf: (v) => ({ '1.2.0-rc.1': true, '1.2.0-rc.2': false })[v],
  });
  assert.deepEqual(result, { status: 'blocked', reason: 'e2e_candidate_red' });
  assert.match(refused[0].note, /1\.2\.0-rc\.2/);
  assert.deepEqual(state.writes, []);
});

test('a final version with a green last candidate is tagged, and its earlier candidates do not count', async (t) => {
  const state = world('1.2.0', ['v1.2.0-rc.1', 'v1.2.0-rc.2']);
  const { result, refused } = await release(t, state, { greenOf: (v) => v === '1.2.0-rc.2' });
  assert.equal(result.status, 'released');
  assert.deepEqual(refused, []);
  assert.deepEqual(state.writes[0], ['createTag', 'v1.2.0', sha]);
});

test('a prerelease is not gated by a candidate run, so release candidates are tagged as before', async (t) => {
  const state = world('1.2.0-rc.3');
  const { result, refused } = await release(t, state, { greenOf: () => undefined });
  assert.equal(result.status, 'released');
  assert.deepEqual(refused, []);
});

test('a final version of another repository is not gated by ForgeHands end-to-end runs', async (t) => {
  const state = world('1.2.0');
  const { result } = await release(t, state, { greenOf: () => undefined, forgehandsRepository: 'owner/other' });
  assert.equal(result.status, 'released');
});

test('a refused final in a dry run writes nothing and the refusal is not sent', async (t) => {
  const state = world('1.2.0', ['v1.2.0-rc.1']);
  const { result, refused } = await release(t, state, { greenOf: () => undefined, dry: true });
  assert.deepEqual(result, { status: 'blocked', reason: 'e2e_candidate_missing' });
  assert.deepEqual(refused, []);
  assert.deepEqual(state.writes, []);
});

test('the release journal keeps the version, the pull request and the closing issue of a release', async (t) => {
  const state = world('1.2.0', ['v1.2.0-rc.1']);
  const { journal } = await release(t, state, { greenOf: (v) => v === '1.2.0-rc.1' });
  const record = await journal.read('default', repo, 'v1.2.0', sha);
  assert.equal(record.state, 'released');
  assert.equal(record.version, '1.2.0');
  assert.equal(record.pullRequest, 7);
  assert.equal(record.ticket, 5);
});

test('a candidate result is kept per version: a later run of another version keeps it, and a restart reads it back', async (t) => {
  const directory = await journalDirectory(t);
  const file = join(directory, 'jobs.json');
  const jobs = new JobStore(file, quiet, createStateFiles());
  await jobs.load();
  await jobs.commitMeta('candidate_e2e', (rows) =>
    recordCandidate(rows ?? [], { version: '1.2.0-rc.1', ok: true, finished: 1 }),
  );
  // A later run of another version replaces only its own row; the last record of the suite is not the candidate's.
  await jobs.commitMeta('candidate_e2e', (rows) =>
    recordCandidate(rows ?? [], { version: '1.2.1', ok: false, finished: 2 }),
  );
  const restarted = new JobStore(file, quiet, createStateFiles());
  await restarted.load();
  assert.equal(candidateGreenOf(restarted.meta.candidate_e2e, '1.2.0-rc.1'), true);
  assert.equal(candidateGreenOf(restarted.meta.candidate_e2e, '1.2.1'), false);
  assert.equal(candidateGreenOf(restarted.meta.candidate_e2e, '1.2.0-rc.9'), undefined);
  const text = await readText(file, 'utf8');
  assert.match(text, /"candidate_e2e"/);
});

test('a run is green only when every scenario held, was decided and left its cleanup clean', () => {
  assert.equal(runIsGreen(run('1.2.0')), true);
  assert.equal(runIsGreen(run('1.2.0', { red: 'delivery' })), false);
  assert.equal(runIsGreen(run('1.2.0', { error: 'queue' })), false);
  const inconclusive = run('1.2.0');
  inconclusive.results[0].inconclusive = true;
  assert.equal(runIsGreen(inconclusive), false);
  const dirty = run('1.2.0');
  dirty.results[1].cleanup = 'failed';
  assert.equal(runIsGreen(dirty), false);
});

test('the final gate names the last candidate, not the first, when several are tagged', () => {
  const tags = ['v1.2.0-rc.2', 'v1.2.0-rc.10', 'v1.2.0-rc.9'];
  const gate = candidateGate({ major: 1, minor: 2, patch: 0, prerelease: [] }, tags, 'v{version}', () => undefined);
  assert.equal(gate.ok, false);
  assert.match(gate.note, /1\.2\.0-rc\.10/);
  assert.deepEqual(
    candidateGate({ major: 1, minor: 2, patch: 0, prerelease: [] }, ['v1.2.0-rc.1'], 'v{version}', () => true),
    { ok: true },
  );
});

test('the status lists releases with their stage, and an end-to-end result in place of the stage', async (t) => {
  const directory = await journalDirectory(t);
  const journal = new TicketJournal(directory);
  const put = (tag, commit, extra) =>
    journal.write('default', {
      repository: repo,
      tag,
      commitSha: commit,
      version: tag.slice(1),
      pullRequest: 7,
      ...extra,
    });
  await put('v1.2.0', 'c'.repeat(40), { state: 'awaiting_artifact', deadline: 9 });
  await put('v1.2.1', 'd'.repeat(40), { state: 'artifact_timeout', reason: 'artifact_missing' });
  await put('v1.2.2', 'e'.repeat(40), {
    state: 'deployment_proposed',
    deployment: { repository: 'owner/deploy', pullRequest: 2 },
  });
  await put('v1.2.3', 'f'.repeat(40), { state: 'released', endToEnd: { result: 'green', state: 'sent' } });
  await put('v1.2.4', '1'.repeat(40), { state: 'released', endToEnd: { result: 'red', state: 'sent' } });
  await put('v1.2.5', '2'.repeat(40), { state: 'tagged' });
  const rows = await releasesStatus(journal, 'default');
  const states = Object.fromEntries(rows.map((row) => [row.tag, row.state]));
  assert.deepEqual(states, {
    'v1.2.0': 'awaiting artifact',
    'v1.2.1': 'artifact missing',
    'v1.2.2': 'deployment proposed',
    'v1.2.3': 'end-to-end green',
    'v1.2.4': 'end-to-end red',
    'v1.2.5': 'tagged',
  });
  assert.equal(rows.find((row) => row.tag === 'v1.2.3').stage, 'tagged');
  assert.equal(rows.find((row) => row.tag === 'v1.2.0').version, '1.2.0');
});

test('the status of releases is null, not an empty list, when the release journal cannot be read', async () => {
  const journal = new TicketJournal('/nonexistent/forgehands-journal');
  assert.equal(await releasesStatus(journal, 'default'), null);
});

test('FORGEHANDS_REPOSITORY names an allowed repository, and is read in lower case', () => {
  const base = {
    FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
    ALLOWED_REPOS: 'owner/repo',
    OPENHANDS_API_URL: 'http://openhands:8000',
    OPENHANDS_API_KEY: 'k'.repeat(24),
    LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222' } }),
  };
  assert.equal(loadConfig({ ...base, FORGEHANDS_REPOSITORY: 'Owner/Repo' }, quiet).forgehandsRepository, 'owner/repo');
  assert.equal(loadConfig(base, quiet).forgehandsRepository ?? null, null);
  assert.throws(() => loadConfig({ ...base, FORGEHANDS_REPOSITORY: 'owner/other' }, quiet), /not in ALLOWED_REPOS/);
  assert.throws(() => loadConfig({ ...base, FORGEHANDS_REPOSITORY: 'not a repo' }, quiet), /must be owner\/repository/);
});

test('the RC workflows do not depend on the label flow or its final gate', async () => {
  const tools = (await readdir('tools')).filter((name) => /^rc-.*\.ts$/.test(name));
  assert.ok(tools.length > 5, 'the RC tools are found');
  const workflows = (await readdir('.forgejo/workflows')).filter((name) => /^rc-.*\.ya?ml$/.test(name));
  assert.ok(workflows.length > 2, 'the RC workflows are found');
  for (const file of [
    ...tools.map((name) => 'tools/' + name),
    ...workflows.map((name) => '.forgejo/workflows/' + name),
  ]) {
    assert.doesNotMatch(await readText(file, 'utf8'), /ticket-release|e2e-report|candidateGate|candidate_e2e/, file);
  }
});
