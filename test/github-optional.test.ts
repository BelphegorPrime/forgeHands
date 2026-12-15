// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DryLog } from '#src/dry.js';
import { GitHubForge, githubTransport } from '#src/forge/github/index.js';

const sha = 'a'.repeat(40);
const parent = 'b'.repeat(40);
const tip = 'c'.repeat(40);

// Answers by method and decoded path with its query. A route is a fixed answer, or a function of the call count of that route (so a
// read after a write can see the write). `next: true` adds a Link header naming a later page. A missing route is a 404. Every call is recorded.
function wire(routes = {}) {
  const calls = [];
  const hits = {};
  const send = async (input, init = {}) => {
    const url = new URL(String(input));
    const path = decodeURIComponent(url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, '') + url.search);
    const key = init.method + ' ' + path;
    calls.push({ key, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    hits[key] = (hits[key] ?? 0) + 1;
    let route = routes[key];
    if (typeof route === 'function') route = route(hits[key]);
    if (route === undefined) return new Response('{}', { status: 404 });
    const status = route.status ?? 200;
    const headers = { 'content-type': 'application/json' };
    if (route.next) headers.link = '<https://api.github.com/next>; rel="next"';
    if (status === 204) return new Response(null, { status });
    return new Response(JSON.stringify(route.body ?? {}), { status, headers });
  };
  return { send, calls };
}

function forgeWith(send, dry = new DryLog(), options = {}) {
  return new GitHubForge(githubTransport({ token: 'secret-token', timeoutMs: 5000, ...options }, send, dry));
}

const repo = 'owner/repo';

test('agent login is the token user login in lower case, and a missing login throws', async () => {
  const { send } = wire({ 'GET /user': { body: { login: 'Forge-Bot' } } });
  assert.equal(await forgeWith(send).agentLogin(), 'forge-bot');
  const broken = wire({ 'GET /user': { body: {} } });
  await assert.rejects(forgeWith(broken.send).agentLogin(), /github_answer_invalid user/);
});

test('commit parents are named in order, and an answer without them throws', async () => {
  const { send } = wire({
    ['GET /commits/' + sha]: { body: { parents: [{ sha: parent }, { sha: tip }] } },
  });
  assert.deepEqual(await forgeWith(send).commitParents(repo, sha), [parent, tip]);
  const broken = wire({ ['GET /commits/' + sha]: { body: {} } });
  await assert.rejects(forgeWith(broken.send).commitParents(repo, sha), /github_answer_invalid parents/);
});

test('a repository without a workflow folder has no workflows, and an unknown answer throws', async () => {
  const none = wire({});
  assert.equal(await forgeWith(none.send).hasWorkflows(repo, sha), false);
  const some = wire({ [`GET /contents/.github/workflows?ref=${sha}`]: { body: [{ name: 'ci.yml' }] } });
  assert.equal(await forgeWith(some.send).hasWorkflows(repo, sha), true);
  const odd = wire({ [`GET /contents/.github/workflows?ref=${sha}`]: { body: { type: 'file' } } });
  await assert.rejects(forgeWith(odd.send).hasWorkflows(repo, sha), /github_answer_invalid/);
});

test('a file is read as base64 with its blob sha, and a folder is refused as a file', async () => {
  const { send } = wire({
    [`GET /contents/docs/a.md?ref=${sha}`]: {
      body: { type: 'file', sha: 'blob1', encoding: 'base64', content: 'aGVs\nbG8=' },
    },
    [`GET /contents/docs?ref=${sha}`]: { body: [{ name: 'a.md' }] },
  });
  const forge = forgeWith(send);
  assert.deepEqual(await forge.readFile(repo, 'docs/a.md', sha), { sha: 'blob1', content: 'aGVsbG8=' });
  assert.equal(await forge.readFile(repo, 'docs/missing.md', sha), null);
  assert.equal(await forge.fileExists(repo, 'docs/a.md', sha), true);
  assert.equal(await forge.fileExists(repo, 'docs', sha), false);
  await assert.rejects(forge.readFile(repo, 'docs', sha), /github_not_a_file/);
});

test('a knowledge file over its byte limit, or of another kind, is absent without a request', async () => {
  const { send, calls } = wire({
    [`GET /contents/docs/a.md?ref=${sha}`]: {
      body: { type: 'file', path: 'docs/a.md', size: 5, encoding: 'base64', content: Buffer.from('hello').toString('base64') },
    },
  });
  const forge = forgeWith(send);
  assert.equal(await forge.readKnowledgeFile(repo, 'docs/a.md', sha, 4), null);
  assert.equal(await forge.readKnowledgeFile(repo, 'docs/a.md', sha, 100), 'hello');
  const before = calls.length;
  assert.equal(await forge.readKnowledgeFile(repo, 'docs/a.txt', sha, 100), null);
  assert.equal(calls.length, before);
});

test('a new branch starts at the tip of the base and the write goes to the new branch only', async () => {
  const { send, calls } = wire({
    'GET /branches/main': { body: { commit: { sha: tip } } },
    'POST /git/refs': { body: {} },
    'PUT /contents/docs/a.md': { body: { commit: { sha: 'd'.repeat(40) } } },
  });
  const made = await forgeWith(send).writeFile(repo, 'docs/a.md', {
    message: 'change',
    branch: 'main',
    newBranch: 'feat/x',
    content: 'aGk=',
    sha: 'blob1',
  });
  assert.equal(made, 'd'.repeat(40));
  const ref = calls.find((call) => call.key === 'POST /git/refs');
  assert.deepEqual(ref.body, { ref: 'refs/heads/feat/x', sha: tip });
  const put = calls.find((call) => call.key === 'PUT /contents/docs/a.md');
  assert.equal(put.body.branch, 'feat/x');
  assert.equal(put.body.sha, 'blob1');
});

test('a dry run of a file write sends no write request', async () => {
  const { send, calls } = wire({ 'GET /branches/main': { body: { commit: { sha: tip } } } });
  const dry = new DryLog({ log() {}, error() {}, warn() {}, info() {}, debug() {} });
  const forge = forgeWith(send, dry, { dryRun: true, dryRunRepos: new Set() });
  await forge.writeFile(repo, 'docs/a.md', { message: 'x', branch: 'main', content: 'aGk=' });
  await forge.deleteFile(repo, 'docs/a.md', { message: 'x', branch: 'main', sha: 'blob1' });
  assert.ok(calls.every((call) => call.key.startsWith('GET ')));
});

test('a file deletion names the blob sha and the branch', async () => {
  const { send, calls } = wire({ 'DELETE /contents/docs/a.md': { body: { commit: { sha: tip } } } });
  const made = await forgeWith(send).deleteFile(repo, 'docs/a.md', { message: 'rm', branch: 'main', sha: 'blob1' });
  assert.equal(made, tip);
  assert.deepEqual(calls[0].body, { message: 'rm', branch: 'main', sha: 'blob1' });
});

test('label changes come from the issue events, oldest first, and a malformed event makes the read null', async () => {
  const events = [
    { id: 2, event: 'unlabeled', label: { name: 'x' }, actor: { login: 'Bot' }, created_at: '2026-01-02T00:00:00Z' },
    { id: 1, event: 'labeled', label: { name: 'x' }, actor: null, created_at: '2026-01-01T00:00:00Z' },
    { id: 3, event: 'renamed' },
  ];
  const { send } = wire({ 'GET /issues/5/events?per_page=100&page=1': { body: events } });
  assert.deepEqual(await forgeWith(send).labelEvents(repo, 5, 'issue'), [
    { id: 1, action: 'add', label: 'x', actor: null, at: Date.parse('2026-01-01T00:00:00Z') },
    { id: 2, action: 'remove', label: 'x', actor: 'bot', at: Date.parse('2026-01-02T00:00:00Z') },
  ]);
  const broken = wire({
    'GET /issues/5/events?per_page=100&page=1': { body: [{ id: 'x', event: 'labeled', label: { name: 'x' }, created_at: '2026-01-01T00:00:00Z' }] },
  });
  assert.equal(await forgeWith(broken.send).labelEvents(repo, 5, 'issue'), null);
});

test('a milestone is created when missing and read back; one that does not read back throws', async () => {
  const listed = (hit) => ({ body: hit > 1 ? [{ number: 4, title: 'v1.2.0' }] : [] });
  const created = wire({
    'GET /milestones?state=open&per_page=100&page=1': listed,
    'POST /milestones': { body: { number: 4 } },
  });
  assert.equal(await forgeWith(created.send).ensureMilestone(repo, 'v1.2.0'), 4);
  const lost = wire({ 'GET /milestones?state=open&per_page=100&page=1': { body: [] }, 'POST /milestones': { body: {} } });
  await assert.rejects(forgeWith(lost.send).ensureMilestone(repo, 'v1.2.0'), /github_milestone_unconfirmed/);
});

test('an issue in a milestone is confirmed by reading it back', async () => {
  const { send } = wire({
    'POST /issues': { body: { number: 9 } },
    'GET /issues/9': { body: { number: 9, title: 'T', state: 'open', milestone: { number: 4 } } },
  });
  assert.equal(await forgeWith(send).createMilestonedIssue(repo, 'T', 'body', 4), 9);
  const other = wire({
    'POST /issues': { body: { number: 9 } },
    'GET /issues/9': { body: { number: 9, title: 'T', state: 'open', milestone: { number: 5 } } },
  });
  await assert.rejects(forgeWith(other.send).createMilestonedIssue(repo, 'T', 'body', 4), /github_milestone_unconfirmed/);
});

test('pull requests of a head are read in every page, and a pull request is opened as a draft', async () => {
  const { send, calls } = wire({
    'GET /pulls?state=all&head=owner:feat/x&per_page=100&page=1': { body: [{ number: 1 }], next: true },
    'GET /pulls?state=all&head=owner:feat/x&per_page=100&page=2': { body: [{ number: 2 }] },
    'POST /pulls': { body: {} },
  });
  const forge = forgeWith(send);
  assert.deepEqual(
    (await forge.pullsByHead(repo, 'feat/x')).map((pull) => pull.number),
    [1, 2],
  );
  await forge.createPull(repo, { head: 'feat/x', base: 'main', title: 'T', body: 'B' });
  assert.equal(calls.at(-1).body.draft, true);
});

test('a branch removal answers gone when the branch is already missing', async () => {
  const gone = wire({});
  assert.equal(await forgeWith(gone.send).removeBranch(repo, 'feat/x'), 'gone');
  const there = wire({ 'DELETE /git/refs/heads/feat/x': { status: 204 } });
  assert.equal(await forgeWith(there.send).removeBranch(repo, 'feat/x'), 'deleted');
});

test('a tag is followed to its commit through an annotated tag object, and a prefix match is not the tag', async () => {
  const annotated = wire({
    'GET /git/ref/tags/v1.0.0': { body: { ref: 'refs/tags/v1.0.0', object: { type: 'tag', sha: 'd'.repeat(40) } } },
    ['GET /git/tags/' + 'd'.repeat(40)]: { body: { object: { type: 'commit', sha: 'e'.repeat(40) } } },
  });
  assert.equal(await forgeWith(annotated.send).tagCommit(repo, 'v1.0.0'), 'e'.repeat(40));
  const missing = wire({});
  assert.equal(await forgeWith(missing.send).tagCommit(repo, 'v9'), null);
  const prefix = wire({
    'GET /git/ref/tags/v1': { body: [{ ref: 'refs/tags/v1.0.0', object: { type: 'commit', sha } }] },
  });
  assert.equal(await forgeWith(prefix.send).tagCommit(repo, 'v1'), null);
});

test('a release is read by its tag, absent when there is none, and published as a release not a draft', async () => {
  const { send, calls } = wire({
    'GET /releases/tags/v1.0.0': { body: { id: 7, tag_name: 'v1.0.0' } },
    'POST /releases': { body: {} },
  });
  const forge = forgeWith(send);
  assert.equal((await forge.releaseByTag(repo, 'v1.0.0')).id, 7);
  assert.equal(await forge.releaseByTag(repo, 'v0.0.1'), null);
  await forge.createRelease(repo, { tag: 'v1.0.0', commitSha: sha, name: 'v1.0.0', body: 'notes', prerelease: false });
  assert.deepEqual(calls.at(-1).body, {
    tag_name: 'v1.0.0',
    target_commitish: sha,
    name: 'v1.0.0',
    body: 'notes',
    prerelease: false,
    draft: false,
  });
});

test('a tag is created as a reference to the commit', async () => {
  const { send, calls } = wire({ 'POST /git/refs': { body: {} } });
  await forgeWith(send).createTag(repo, 'v1.0.0', sha);
  assert.deepEqual(calls[0].body, { ref: 'refs/tags/v1.0.0', sha });
});

test('a run reports its conclusion once it completed, and running or waiting before', async () => {
  const runs = {
    'GET /actions/runs/7': (hit) => ({ body: { status: 'completed', conclusion: 'success' } }),
    'GET /actions/runs/8': { body: { status: 'in_progress' } },
    'GET /actions/runs/9': { body: { status: 'queued' } },
  };
  const forge = forgeWith(wire(runs).send);
  assert.equal(await forge.runStatus(repo, 7), 'success');
  assert.equal(await forge.runStatus(repo, 8), 'running');
  assert.equal(await forge.runStatus(repo, 9), 'waiting');
});

test('a workflow dispatch names the branch and the inputs, and a run is not named by GitHub', async () => {
  const { send, calls } = wire({ 'POST /actions/workflows/release.yml/dispatches': { status: 204 } });
  assert.equal(await forgeWith(send).dispatchWorkflow(repo, 'release.yml', 'refs/heads/main', { version: '1' }), null);
  assert.deepEqual(calls[0].body, { ref: 'main', inputs: { version: '1' } });
});

test('commit statuses are paged over one list of legacy statuses and check runs', async () => {
  const { send } = wire({
    [`GET /commits/${sha}/status?per_page=100&page=1`]: { body: { statuses: [{ context: 'a', state: 'success' }] } },
    [`GET /commits/${sha}/check-runs?per_page=100&page=1`]: {
      body: { check_runs: [{ name: 'b', status: 'completed', conclusion: 'failure' }] },
    },
  });
  const forge = forgeWith(send);
  const first = await forge.commitStatusPage(repo, sha, 1, 1);
  assert.equal(first.total, '2');
  assert.equal(first.next, true);
  assert.equal(first.body.statuses[0].context, 'a');
  const second = await forge.commitStatusPage(repo, sha, 2, 1);
  assert.equal(second.next, false);
  assert.deepEqual(second.body.statuses.map((row) => [row.context, row.status]), [['b', 'failure']]);
});

test('issue lists leave out pull requests, and a label with a comma is refused', async () => {
  const { send } = wire({
    'GET /issues?state=open&per_page=50&page=1': {
      body: [
        { number: 1, title: 'issue', state: 'open' },
        { number: 2, title: 'pull', state: 'open', pull_request: {} },
      ],
    },
  });
  const forge = forgeWith(send);
  const issues = await forge.listIssues(repo, { state: 'open', limit: 50, page: 1 });
  assert.deepEqual(issues.map((issue) => issue.number), [1]);
  await assert.rejects(forge.issuesWithLabel(repo, 'a,b', 10), /github_label_invalid/);
});

test('an issue is created with its title and body and read back as an issue', async () => {
  const { send, calls } = wire({ 'POST /issues': { body: { number: 3, title: 'T', state: 'open' } } });
  const issue = await forgeWith(send).createIssue(repo, 'T', 'B');
  assert.equal(issue.number, 3);
  assert.deepEqual(calls[0].body, { title: 'T', body: 'B' });
});

test('members GitHub cannot answer faithfully are absent, so the core refuses those paths', () => {
  const forge = forgeWith(wire().send);
  for (const name of [
    'riskCommitStatus',
    'actionRun',
    'actionRunJobs',
    'deployKey',
    'syncMirrors',
    'dispatchReleaseProposal',
    'readVerifiedReleaseRange',
    'getReleaseIssue',
    'releaseDependencies',
  ])
    assert.equal(forge[name], undefined, name);
});
