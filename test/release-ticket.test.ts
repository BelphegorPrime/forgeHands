// @ts-nocheck -- the fake forge implements only the calls the ticket release uses.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { releaseRouteOf } from '#src/release/instance-routing.js';
import { TicketJournal } from '#src/release/ticket-journal.js';
import {
  executeTicketRelease,
  handleTicketMerge,
  prepareTicketRelease,
  ticketForgeOf,
  unroutedTicketMerge,
} from '#src/release/ticket-release.js';
import { JobStore } from '#src/store/jobs.js';
import { normalizeMergedPull } from '#src/webhook/merged-pull.js';

const repo = 'owner/repo';
const sha = 'a'.repeat(40);
const oldSha = 'b'.repeat(40);
const quiet = { error() {} };
const labels = { releaseLabel: 'release', hotfixLabel: 'hotfix' };
const settings = {
  tagPattern: 'v{version}',
  versionFiles: ['package.json', 'package-lock.json'],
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
    closingIssues: [],
    ...overrides,
  };
}

function world(overrides = {}) {
  return {
    defaultBranch: 'master',
    files: new Map([
      [sha + ':package.json', '{"version":"1.2.0"}'],
      [sha + ':package-lock.json', '{"version":"1.2.0"}'],
      [sha + ':CHANGELOG.md', '# Changes\n\n## 1.2.0\n\n- Fixes the thing\n\n## 1.1.0\n\n- Older\n'],
    ]),
    tags: new Map([['v1.1.0', oldSha]]),
    releases: new Map(),
    statuses: [{ context: 'ci', status: 'success' }],
    issueLabels: new Map(),
    openIssues: [],
    comments: [],
    closed: [],
    writes: [],
    loseCreateTagAnswer: false,
    ...overrides,
  };
}

function fakeForge(state) {
  const forge = {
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
    labelsOf: async (_repo, number) => (state.issueLabels.get(number) ?? []).map((name) => ({ name })),
    tagCommit: async (_repo, tag) => state.tags.get(tag) ?? null,
    createTag: async (_repo, tag, commitSha) => {
      state.writes.push(['createTag', tag, commitSha]);
      state.tags.set(tag, commitSha);
      if (state.loseCreateTagAnswer) throw new Error('connection reset');
    },
    releaseByTag: async (_repo, tag) => state.releases.get(tag) ?? null,
    createRelease: async (_repo, input) => {
      state.writes.push(['createRelease', input.tag, input.commitSha]);
      state.releases.set(input.tag, {
        tag_name: input.tag,
        draft: false,
        target_commitish: input.commitSha,
        body: input.body,
      });
    },
    addComment: async (_repo, number, body) => {
      state.writes.push(['addComment', number]);
      state.comments.push([number, body]);
    },
    closeIssue: async (_repo, number) => {
      state.writes.push(['closeIssue', number]);
      state.closed.push(number);
    },
    removeLabel: async (_repo, number, label) => {
      state.writes.push(['removeLabel', number, label.name]);
      state.issueLabels.set(
        number,
        (state.issueLabels.get(number) ?? []).filter((name) => name !== label.name),
      );
    },
    issuesWithLabel: async (_repo, label) =>
      [...state.issueLabels]
        .filter(([number, names]) => state.openIssues.includes(number) && names.includes(label))
        .map(([number, names]) => ({ number, state: 'open', labels: names.map((name) => ({ id: name, name })) })),
  };
  return ticketForgeOf(forge);
}

// The release ticket state lives in the job ledger: a loaded store in a temporary folder.
async function journalLedger(t) {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-ticket-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const jobs = new JobStore(join(dir, 'jobs.json'), quiet);
  await jobs.load();
  return jobs;
}

function input(state, overrides = {}) {
  return {
    merge: merge(),
    settings,
    labels,
    releaseAllowedSenders: new Set(['marcel']),
    allowedSenders: null,
    forge: fakeForge(state),
    journal: new TicketJournal(overrides.jobs),
    instance: 'default',
    dry: false,
    logger: quiet,
    ...overrides,
  };
}

test('a merged pull request starts a ticket release only with a release or hotfix label', async (t) => {
  const state = world();
  const jobs = await journalLedger(t);
  assert.deepEqual(await handleTicketMerge(input(state, { jobs, merge: merge({ labels: ['bug'] }) })), {
    status: 'ignored',
    reason: 'no_ticket_label',
  });
  assert.deepEqual(await handleTicketMerge(input(state, { jobs, merge: merge({ labels: ['release', 'hotfix'] }) })), {
    status: 'blocked',
    reason: 'ambiguous_ticket_label',
  });
  assert.deepEqual(state.writes, []);
});

test('a ticket merge by a sender outside the release list writes nothing', async (t) => {
  const state = world();
  const jobs = await journalLedger(t);
  const result = await handleTicketMerge(input(state, { jobs, merge: merge({ merger: 'mallory' }) }));
  assert.deepEqual(result, { status: 'ignored', reason: 'merger_not_authorized' });
  assert.deepEqual(state.writes, []);
});

test('a release ticket that merges outside the default branch is refused before any write', async (t) => {
  const state = world();
  const jobs = await journalLedger(t);
  const result = await handleTicketMerge(input(state, { jobs, merge: merge({ baseRef: 'feature' }) }));
  assert.deepEqual(result, { status: 'blocked', reason: 'not_default_branch' });
  assert.deepEqual(state.writes, []);
});

test('a release is refused until required_checks is set, and an empty list states that no gate is wanted', async (t) => {
  const state = world();
  const jobs = await journalLedger(t);
  const unset = await handleTicketMerge(input(state, { jobs, settings: { ...settings, requiredChecks: undefined } }));
  assert.deepEqual(unset, { status: 'blocked', reason: 'required_checks_unset' });
  const gateless = await handleTicketMerge(input(state, { jobs, settings: { ...settings, requiredChecks: [] } }));
  assert.equal(gateless.status, 'released');
});

test('a red or missing required check blocks the tag', async (t) => {
  const jobs = await journalLedger(t);
  const red = world({ statuses: [{ context: 'ci', status: 'failure' }] });
  assert.deepEqual(await handleTicketMerge(input(red, { jobs })), {
    status: 'blocked',
    reason: 'required_check_not_green',
  });
  const missing = world({ statuses: [] });
  assert.deepEqual(await handleTicketMerge(input(missing, { jobs })), {
    status: 'blocked',
    reason: 'required_check_not_green',
  });
  assert.deepEqual(red.writes, []);
  assert.deepEqual(missing.writes, []);
});

test('a version that is not newer than the latest tag, or has no changelog section, blocks the release', async (t) => {
  const jobs = await journalLedger(t);
  const older = world({
    files: new Map([
      [sha + ':package.json', '{"version":"1.0.5"}'],
      [sha + ':package-lock.json', '{"version":"1.0.5"}'],
      [sha + ':CHANGELOG.md', '## 1.0.5\n\n- Late fix\n'],
    ]),
  });
  assert.deepEqual(await handleTicketMerge(input(older, { jobs })), {
    status: 'blocked',
    reason: 'version_not_newer',
  });
  const noSection = world({
    files: new Map([
      [sha + ':package.json', '{"version":"1.2.0"}'],
      [sha + ':package-lock.json', '{"version":"1.2.0"}'],
      [sha + ':CHANGELOG.md', '## 1.1.0\n\n- Older\n'],
    ]),
  });
  assert.deepEqual(await handleTicketMerge(input(noSection, { jobs })), {
    status: 'blocked',
    reason: 'changelog_section_missing',
  });
  assert.deepEqual(older.writes, []);
  assert.deepEqual(noSection.writes, []);
});

test('a release writes its tag and release at the merge commit, then reports and closes its ticket', async (t) => {
  const state = world({ issueLabels: new Map([[3, ['release']]]) });
  const jobs = await journalLedger(t);
  const result = await handleTicketMerge(input(state, { jobs, merge: merge({ closingIssues: [3] }) }));
  assert.equal(result.status, 'released');
  assert.equal(state.tags.get('v1.2.0'), sha);
  assert.equal(state.releases.get('v1.2.0').target_commitish, sha);
  assert.match(state.releases.get('v1.2.0').body, /Fixes the thing/);
  assert.deepEqual(state.closed, [3]);
  assert.deepEqual(
    state.comments.map(([number]) => number),
    [7, 3],
  );
});

test('a closing issue without the ticket label is not closed', async (t) => {
  const state = world({ issueLabels: new Map([[3, ['bug']]]) });
  const jobs = await journalLedger(t);
  await handleTicketMerge(input(state, { jobs, merge: merge({ closingIssues: [3] }) }));
  assert.deepEqual(state.closed, []);
});

test('a tag answer lost after it was written is read back and not sent a second time', async (t) => {
  const state = world({ loseCreateTagAnswer: true });
  const jobs = await journalLedger(t);
  const result = await handleTicketMerge(input(state, { jobs }));
  assert.equal(result.status, 'released');
  assert.equal(state.writes.filter(([kind]) => kind === 'createTag').length, 1);
});

test('an existing tag on another commit blocks the release without any write', async (t) => {
  const state = world({
    tags: new Map([
      ['v1.1.0', oldSha],
      ['v1.2.0', 'c'.repeat(40)],
    ]),
  });
  const jobs = await journalLedger(t);
  assert.deepEqual(await handleTicketMerge(input(state, { jobs })), { status: 'blocked', reason: 'tag_conflict' });
  assert.deepEqual(state.writes, []);
});

test('a second run after a recorded release changes nothing', async (t) => {
  const state = world();
  const jobs = await journalLedger(t);
  assert.equal((await handleTicketMerge(input(state, { jobs }))).status, 'released');
  const writesAfterFirst = state.writes.length;
  assert.equal((await handleTicketMerge(input(state, { jobs }))).status, 'already_released');
  assert.equal(state.writes.length, writesAfterFirst);
});

test('a dry run decides as usual and writes nothing', async (t) => {
  const state = world();
  const jobs = await journalLedger(t);
  const result = await handleTicketMerge(input(state, { jobs, dry: true }));
  assert.deepEqual(result, { status: 'dry_run', reason: 'v1.2.0' });
  assert.deepEqual(state.writes, []);
});

test('a hotfix on a release line patches that line by one and refuses another line', async (t) => {
  const jobs = await journalLedger(t);
  const patch = world({
    files: new Map([
      [sha + ':package.json', '{"version":"1.1.1"}'],
      [sha + ':package-lock.json', '{"version":"1.1.1"}'],
      [sha + ':CHANGELOG.md', '## 1.1.1\n\n- Hotfix\n'],
    ]),
  });
  const hotfix = merge({ labels: ['hotfix'], baseRef: 'release/1.1' });
  assert.equal((await handleTicketMerge(input(patch, { jobs, merge: hotfix }))).status, 'released');
  assert.equal(patch.tags.get('v1.1.1'), sha);

  const otherLine = world();
  assert.deepEqual(
    await handleTicketMerge(input(otherLine, { jobs, merge: merge({ labels: ['hotfix'], baseRef: 'release/1.3' }) })),
    { status: 'blocked', reason: 'version_not_on_line' },
  );
  assert.deepEqual(otherLine.writes, []);
});

test('a hotfix on a line that has no earlier release is refused', async (t) => {
  const jobs = await journalLedger(t);
  const state = world({
    files: new Map([
      [sha + ':package.json', '{"version":"2.0.1"}'],
      [sha + ':package-lock.json', '{"version":"2.0.1"}'],
      [sha + ':CHANGELOG.md', '## 2.0.1\n\n- Hotfix\n'],
    ]),
  });
  const result = await handleTicketMerge(
    input(state, { jobs, merge: merge({ labels: ['hotfix'], baseRef: 'release/2.0' }) }),
  );
  assert.deepEqual(result, { status: 'blocked', reason: 'no_release_on_line' });
});

test('an old release ticket that cannot be read blocks the release before the tag is written', async (t) => {
  const state = world();
  const jobs = await journalLedger(t);
  const legacy = join(jobs.file, '..', 'jobs.json.release-tickets');
  await mkdir(legacy, { mode: 0o700 });
  await writeFile(join(legacy, '0'.repeat(64) + '.json'), '{not json');
  const decision = await prepareTicketRelease(input(state, { jobs }), fakeForge(state));
  assert.equal(decision.status, 'plan');
  const result = await executeTicketRelease(decision.plan, {
    forge: fakeForge(state),
    journal: new TicketJournal(jobs, legacy),
    instance: 'default',
    logger: quiet,
  });
  assert.deepEqual(result, { status: 'blocked', reason: 'journal_unavailable' });
  assert.deepEqual(state.writes, []);
});

test('a merged pull request becomes a trigger only for allowed repositories with a merge commit', () => {
  const payload = {
    action: 'closed',
    repository: { full_name: repo },
    pull_request: {
      number: 7,
      merged: true,
      merge_commit_sha: sha,
      base: { ref: 'master' },
      labels: [{ name: 'release' }],
      body: 'Closes #3 and fixes #3, resolved #9',
    },
    sender: { login: 'Marcel' },
  };
  const allowed = new Set([repo]);
  const merged = normalizeMergedPull(payload, allowed);
  assert.equal(merged.pullRequest, 7);
  assert.equal(merged.merger, 'marcel');
  assert.deepEqual(merged.closingIssues, [3, 9]);
  assert.equal(
    normalizeMergedPull({ ...payload, pull_request: { ...payload.pull_request, merged: false } }, allowed),
    null,
  );
  assert.equal(normalizeMergedPull({ ...payload, action: 'opened' }, allowed), null);
  assert.equal(normalizeMergedPull(payload, new Set(['other/repo'])), null);
  assert.equal(
    normalizeMergedPull({ ...payload, pull_request: { ...payload.pull_request, merge_commit_sha: 'xyz' } }, allowed),
    null,
  );
});

test('a tagged release takes the release-suggested label off the open ticket and the issues it closes', async (t) => {
  const state = world({
    issueLabels: new Map([
      [40, ['ai:plan', 'release-suggested']],
      [41, ['release-suggested']],
    ]),
    openIssues: [40],
  });
  const jobs = await journalLedger(t);
  const result = await handleTicketMerge(input(state, { jobs, merge: merge({ closingIssues: [41] }) }));
  assert.deepEqual(result, { status: 'released' });
  assert.equal(state.tags.get('v1.2.0'), sha);
  assert.deepEqual(
    state.writes.filter((write) => write[0] === 'removeLabel'),
    [
      ['removeLabel', 40, 'release-suggested'],
      ['removeLabel', 41, 'release-suggested'],
    ],
  );
  assert.deepEqual(state.issueLabels.get(40), ['ai:plan']);
  assert.deepEqual(state.issueLabels.get(41), []);
});

test('a release-suggested label on a ticket does not change the outcome of a merge', async (t) => {
  const plain = world({ openIssues: [] });
  const suggested = world({ issueLabels: new Map([[41, ['release-suggested']]]), openIssues: [41] });
  const jobs = await journalLedger(t);
  const decide = (state) =>
    prepareTicketRelease(input(state, { jobs, merge: merge({ closingIssues: [41] }) }), fakeForge(state));
  const before = await decide(plain);
  const after = await decide(suggested);
  assert.equal(before.status, 'plan');
  assert.deepEqual(after, before);
  assert.deepEqual(await handleTicketMerge(input(suggested, { jobs, merge: merge({ closingIssues: [41] }) })), {
    status: 'released',
  });
});

test('a release already recorded as released still clears the release-suggested label', async (t) => {
  const state = world({
    issueLabels: new Map([[41, ['release-suggested']]]),
    openIssues: [],
  });
  const jobs = await journalLedger(t);
  const journal = new TicketJournal(jobs);
  await journal.write('default', { state: 'released', repository: repo, tag: 'v1.2.0', commitSha: sha });
  const result = await executeTicketRelease(
    {
      kind: 'release',
      repository: repo,
      pullRequest: 7,
      mergeCommitSha: sha,
      tag: 'v1.2.0',
      version: '1.2.0',
      prerelease: false,
      body: 'Notes',
      ticket: null,
      closes: [41],
    },
    { forge: fakeForge(state), journal, instance: 'default', logger: quiet },
  );
  assert.deepEqual(result, { status: 'already_released', tag: 'v1.2.0' });
  assert.deepEqual(state.writes, [['removeLabel', 41, 'release-suggested']]);
});

test('a release in a repository on the second forge instance writes through that instance and not the default', async (t) => {
  const defaultState = world();
  const betaState = world();
  const jobs = await journalLedger(t);
  const route = releaseRouteOf(
    repo,
    new Map([
      ['default', fakeForge(defaultState)],
      ['beta', fakeForge(betaState)],
    ]),
    new Map([[repo, 'beta']]),
  );
  assert.equal(route.ok, true);
  const result = await handleTicketMerge(input(betaState, { jobs, forge: route.forge, instance: route.instance }));
  assert.equal(result.status, 'released');
  assert.equal(betaState.tags.get('v1.2.0'), sha);
  assert.deepEqual(defaultState.writes, []);
  assert.equal(defaultState.tags.has('v1.2.0'), false);
  // The ledger records the release under the instance that wrote it, so the default instance has no record of the same tag.
  const journal = new TicketJournal(jobs);
  assert.equal((await journal.read('beta', repo, 'v1.2.0', sha))?.state, 'released');
  assert.equal(await journal.read('default', repo, 'v1.2.0', sha), null);
});

test('a release whose repository has no instance binding is refused and writes through no forge', async (t) => {
  const defaultState = world();
  const betaState = world();
  const jobs = await journalLedger(t);
  const route = releaseRouteOf(
    repo,
    new Map([
      ['default', fakeForge(defaultState)],
      ['beta', fakeForge(betaState)],
    ]),
    new Map(),
  );
  assert.deepEqual(route, { ok: false, reason: 'repository_instance_missing' });
  const result = unroutedTicketMerge(merge(), labels, route.reason);
  assert.deepEqual(result, { status: 'blocked', reason: 'repository_instance_missing' });
  assert.deepEqual(defaultState.writes, []);
  assert.deepEqual(betaState.writes, []);
  assert.deepEqual(await new TicketJournal(jobs).waiting('default'), []);
});
