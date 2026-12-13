// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { collectIdleBlockers } from '../src/agent/idle-blockers.ts';
import { WaitKeeper } from '../src/agent/wait-keeper.ts';
import { loadConfig } from '../src/config.ts';
import { JobStore } from '../src/store/jobs.ts';

const repo = 'owner/hello';
const config = loadConfig({
  FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
  OPENHANDS_API_URL: 'http://openhands:8000/',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  ALLOWED_REPOS: repo,
  LABEL_ROUTES: JSON.stringify({
    'ai:ready': { profile: '11111111-1111-4111-8111-111111111111', tier: 'free', max_iterations: 40 },
  }),
  AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL',
  FORGE_TOKEN: 'test-token',
  FORGE_URL: 'https://forge.example',
});
let dir;
let n = 0;
const event = (number) => ({
  type: 'issues.labeled',
  label: 'ai:ready',
  repository: { full_name: repo, clone_url: 'https://forge.example/owner/hello.git', default_branch: 'main' },
  issue: {
    number,
    title: 'T' + number,
    body: '',
    html_url: `https://forge.example/owner/hello/issues/${number}`,
    labels: ['ai:ready'],
  },
  sender: { login: 'marcel' },
});
async function setup() {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-idle-blockers-'));
  const jobs = new JobStore(join(dir, 'jobs-' + n++ + '.json'));
  await jobs.load();
  return { jobs };
}
function addJob(
  jobs,
  number,
  waiting_for = [],
  status = 'waiting',
  repository = repo,
  local = waiting_for,
  waiting_for_files = [],
) {
  return jobs.add({
    key: `${repository}#${number}:ai:ready`,
    label: 'ai:ready',
    event: { ...event(number), repository: { ...event(number).repository, full_name: repository } },
    status,
    created: Date.now(),
    attempts: 0,
    waiting_for,
    waiting_for_local: local,
    waiting_for_files,
  });
}
function host(jobs, humanRows, dependencies = async () => [], operatorRows = []) {
  return {
    config,
    jobs,
    waitKeeper: new WaitKeeper({ config, jobs, forge: { dependencies }, now: Date.now, logger: { error() {} } }),
    reminder: { waiting: new Map(humanRows.map((row) => [`${row.repository}#${row.issue}`, row])) },
    operatorWaiting: () => operatorRows,
  };
}
const row = (issue, reason = 'operator_hold', pr = null) => ({
  repository: repo,
  issue,
  pr,
  since: Date.now(),
  reason,
  title: `Held ${issue}`,
});
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});
test('idle blockers cap sorted rows', async () => {
  function addJobInRepo(jobs, repository, number, waiting_for = []) {
    return jobs.add({
      key: `${repository}#${number}:ai:ready`,
      label: 'ai:ready',
      event: {
        ...event(number),
        repository: {
          full_name: repository,
          clone_url: `https://forge.example/${repository}.git`,
          default_branch: 'main',
        },
      },
      status: 'waiting',
      created: Date.now(),
      attempts: 0,
      waiting_for,
      waiting_for_local: waiting_for,
    });
  }
  const rowInRepo = (repository, issue, reason = 'operator_hold', pr = null) => ({
    ...row(issue, reason, pr),
    repository,
  });
  const { jobs } = await setup();
  const alphaRepo = 'Owner/Alpha';
  const betaRepo = 'OWNER/Beta';
  const alphaIssues = [19, 10, 5, 2, 1, 7];
  const betaIssues = [30, 20, 10, 2, 1];
  addJobInRepo(jobs, alphaRepo, 100, alphaIssues);
  addJobInRepo(jobs, betaRepo, 101, betaIssues);

  // Reverse insertion makes the expected order depend on sorting, not fixture order.
  const rows = [
    ...betaIssues
      .slice()
      .reverse()
      .map((issue) => rowInRepo('owner/beta', issue)),
    ...alphaIssues
      .slice()
      .reverse()
      .map((issue) => rowInRepo('owner/alpha', issue)),
  ];
  // A case-variant duplicate must not replace the first row indexed for this ticket.
  rows.unshift(rowInRepo('oWnEr/aLpHa', 2, 'first duplicate wins', 202));
  rows.push(rowInRepo('OWNER/ALPHA', 2, 'later duplicate loses', 203));

  const result = await collectIdleBlockers(host(jobs, rows));
  assert.deepEqual(
    result.map(({ repository, issue }) => `${repository.toLowerCase()}#${issue}`),
    [
      'owner/alpha#1',
      'owner/alpha#2',
      'owner/alpha#5',
      'owner/alpha#7',
      'owner/alpha#10',
      'owner/alpha#19',
      'owner/beta#1',
      'owner/beta#2',
      'owner/beta#10',
      'owner/beta#20',
    ],
  );
  assert.equal(result.length, 10);
  assert.deepEqual(
    [result[1].repository, result[1].issue, result[1].reason, result[1].pr],
    ['oWnEr/aLpHa', 2, 'first duplicate wins', 202],
  );
});

test('idle blockers follow direct and transitive waits', async () => {
  const { jobs } = await setup();
  addJob(jobs, 1, [3, 9, 20], 'waiting', repo, [3, 9, 20], [2]); // A -> B by same-files, C and archived #9; M=20 has no waiting job
  addJob(jobs, 3, [4]); // C -> D
  addJob(jobs, 5, [4]); // E -> D
  addJob(jobs, 6, [7]); // P -> Q
  addJob(jobs, 7, [6]); // Q -> P
  addJob(jobs, 9);
  jobs.markClosed(`${repo}#9`);
  addJob(jobs, 10); // unrelated Z
  const reads = [];
  const rows = [
    row(2, 'needs_answer #4', 202),
    row(4, 'needs_answer'),
    row(7, 'operator_review'),
    row(9),
    row(10),
    row(21),
  ];
  const result = await collectIdleBlockers(
    host(
      jobs,
      rows,
      async (repository, number) => {
        reads.push([repository, number]);
        // M has no waiting job, so its open dependency comes only from the forge.
        if (repository === repo && number === 20) return [{ number: 21, state: 'open', dependencyRepository: repo }];
        return [];
      },
      [row(2, 'duplicate row must lose', 203)],
    ),
  );
  assert.deepEqual(
    result.map(({ issue }) => issue),
    [2, 4, 7, 21],
  );
  assert.ok(
    reads.some(([repository, number]) => repository === repo && number === 20),
    'the fake forge was read for the intermediate ticket',
  );
  assert.deepEqual(
    result.map(({ reason }) => reason),
    ['needs_answer #4', 'needs_answer', 'operator_review', 'operator_hold'],
  );
  assert.deepEqual(
    result.map(({ issue_url }) => issue_url),
    [2, 4, 7, 21].map((issue) => `https://forge.example/owner/hello/issues/${issue}`),
  );
  assert.deepEqual(
    result.map(({ pr, pr_url }) => [pr, pr_url]),
    [
      [202, 'https://forge.example/owner/hello/pulls/202'],
      [null, null],
      [null, null],
      [null, null],
    ],
  );
  assert.deepEqual(result[0].reason_links, { 4: 'https://forge.example/owner/hello/issues/4' });
});
test('idle blockers ignore a self-wait', async () => {
  const { jobs } = await setup();
  addJob(jobs, 12, [12]);
  assert.deepEqual(await collectIdleBlockers(host(jobs, [row(12)])), []);
});

test('the cached Forgejo adapter discovers only verified open same-repository intermediate edges', async () => {
  const { jobs } = await setup();
  addJob(jobs, 1, [2, 8], 'waiting', repo, [2]); // 8 is an unverified number: not a blocker.
  addJob(jobs, 3, [80], 'waiting', repo, []); // legacy/unknown local provenance: use the real adapter.
  const reads = [];
  const h = host(
    jobs,
    [4, 5, 6, 8, 80].map((number) => row(number)),
    async (repository, number) => {
      reads.push([repository, number]);
      if (number === 2)
        return [
          { number: 4, state: 'open', dependencyRepository: repo },
          { number: 5, state: 'open', dependencyRepository: 'owner/foreign' },
          { number: 6, state: 'open' },
          { number: 7, state: 'closed', dependencyRepository: repo },
          { number: 2, state: 'open', dependencyRepository: repo },
          { number: -1, state: 'open', dependencyRepository: repo },
        ];
      if (number === 3) throw new Error('injected read failure');
      return [];
    },
  );
  const result = await collectIdleBlockers(h);
  assert.deepEqual(
    result.map(({ issue }) => issue),
    [4],
  );
  assert.ok(reads.some(([repository, number]) => repository === repo && number === 2));
  assert.ok(reads.some(([repository, number]) => repository === repo && number === 3));
  assert.ok(!reads.some(([, number]) => [1, 5, 6, 8, 80].includes(number)));
  const count = reads.length;
  assert.deepEqual(
    (await collectIdleBlockers(h)).map(({ issue }) => issue),
    [4],
  );
  assert.equal(reads.length, count, 'does not reset or bypass the existing per-pass cache');
});

test('reachable human blockers are unique and limited to ten, retaining same-number tickets from separate repos', async () => {
  const { jobs } = await setup();
  const other = 'zeta/hello';
  const numbers = [43, 41, 6, 42, 44, 5];
  addJob(jobs, 1, [...numbers, 5]);
  addJob(jobs, 2, [5]);
  addJob(jobs, 1, [...numbers, 5], 'waiting', other);
  const rows = [...numbers.map((n) => row(n)), ...numbers.map((n) => ({ ...row(n), repository: other }))].reverse();
  const result = await collectIdleBlockers(host(jobs, rows));
  assert.deepEqual(
    result.map(({ repository, issue }) => repository + '#' + issue),
    [5, 6, 41, 42, 43, 44].map((n) => repo + '#' + n).concat([5, 6, 41, 42].map((n) => other + '#' + n)),
  );
});

test('idle blockers survive a failed forge read', async () => {
  const { jobs } = await setup();
  addJob(jobs, 1, [2, 20]);
  let reads = 0;
  const result = await collectIdleBlockers(
    host(jobs, [row(2), row(3), row(21)], async () => {
      reads += 1;
      throw new Error('transport failed');
    }),
  );
  assert.ok(reads > 0, 'the failed forge read was attempted');
  assert.deepEqual(
    result.map(({ issue }) => issue),
    [2],
  );
});
