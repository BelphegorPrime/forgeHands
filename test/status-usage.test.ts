import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { issueRows, mostExpensiveOpenIssues, type RankingRow } from '#src/server/status/jobs.js';
import { expensiveIssues, issueUsage } from '#src/server/status.js';
import { JobStore } from '#src/store/jobs.js';
import type { DirectConfig, ForgeEvent, JobStatus, TokenTotals } from '#src/types.js';

const t = (prompt: number, completion: number) => ({ prompt, completion, cache_read: 5, cache_write: 0, reasoning: 1 });

test('issueUsage sums the tokens of reported runs per kind, keeps missing values null and ignores a cost', () => {
  const usage = issueUsage([
    { kind: 'issue', tokens: t(100, 10), cost: null },
    { kind: 'ci_success', tokens: null },
    { kind: 'issue', tokens: t(50, 5), cost: 0.5 },
  ]);
  const tokens = { prompt: 150, completion: 15, cache_read: 10, cache_write: 0, reasoning: 2 };
  assert.deepEqual(usage, {
    tokens,
    runs: 3,
    reported: 2,
    by_kind: { issue: { tokens, runs: 2, reported: 2 }, ci_success: { tokens: null, runs: 1, reported: 0 } },
  });
});

test('issueUsage without any report is null, not 0', () => {
  assert.equal(issueUsage([{ kind: 'issue', tokens: null, cost: 3 }]).tokens, null);
});

test('expensiveIssues lists open tickets with tokens, most first, at most the limit', () => {
  const mk = (issue: string, tokens: ReturnType<typeof t> | null, closed?: true) => ({
    issue,
    issue_url: null,
    title: issue,
    rounds: 1,
    ...(closed ? { closed } : {}),
    usage: { runs: 1, reported: tokens ? 1 : 0, by_kind: {}, ...(tokens ? { tokens } : {}) },
  });
  const list = expensiveIssues(
    [mk('r#1', t(10, 1)), mk('r#2', t(500, 1)), mk('r#3', t(900, 1), true), mk('r#4', null), mk('r#5', t(20, 1))],
    2,
  );
  assert.deepEqual(
    list.map((row) => row.issue),
    ['r#2', 'r#5'],
  );
  assert.equal(list[0].tokens, 502);
});

const repo = 'owner/hello';
const NOW = Date.parse('2026-11-18T12:00:00Z');
const PROFILE = '22222222-2222-4222-8222-222222222222';

// One route per role and per follow-up kind, plus a route kind that has no role (main_red).
const ROUTES = {
  'ai:split': { profile: PROFILE, tier: 'free' },
  'ai:plan': { profile: PROFILE, tier: 'free' },
  'ai:ready': { profile: PROFILE, tier: 'free' },
  'ai:changes': { profile: PROFILE, tier: 'free', on: 'pull_request' },
  'ai:fix': { profile: PROFILE, tier: 'free', on: 'ci_failure' },
  'ai:conflict': { profile: PROFILE, tier: 'free', on: 'conflict' },
  'ai:review': { profile: PROFILE, tier: 'free', on: 'ci_success' },
  'ai:epic': { profile: PROFILE, tier: 'free', on: 'epic_done' },
  'ai:security': { profile: PROFILE, tier: 'free', on: 'sensitive_review' },
  'ai:main-red': { profile: PROFILE, tier: 'free', on: 'main_red' },
};

function eventOf(number: number, repository = repo): ForgeEvent {
  return {
    type: 'issues.labeled',
    source: 'forgejo',
    repository: { full_name: repository, clone_url: null, html_url: null, default_branch: null },
    sender: { login: null },
    issue: { number, title: 'Ticket ' + number, body: '', html_url: null, comments: 0, labels: [] },
  };
}

async function setup(): Promise<{ base: string; config: DirectConfig; jobs: JobStore }> {
  const base = await mkdtemp(join(tmpdir(), 'forgehands-usage-'));
  const config = loadConfig({
    FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
    OPENHANDS_API_URL: 'http://openhands:8000/',
    OPENHANDS_API_KEY: 'k'.repeat(24),
    ALLOWED_REPOS: repo,
    LABEL_ROUTES: JSON.stringify(ROUTES),
    SPLIT_LABEL: 'ai:split',
    EPIC_LABEL: 'ai:plan,ai:close',
    DATA_FILE: join(base, 'deliveries.json'),
  }) as DirectConfig;
  const jobs = new JobStore(join(base, 'jobs.json'));
  return { base, config, jobs };
}

type AddJob = {
  label: string;
  created: number;
  issue?: number;
  repository?: string;
  status?: JobStatus;
  tokens?: TokenTotals;
  cost?: number;
};

function addJob(jobs: JobStore, job: AddJob): void {
  const issue = job.issue ?? 7;
  const repository = job.repository ?? repo;
  jobs.add({
    key: `${repository}#${issue}:${job.label}`,
    label: job.label,
    status: job.status ?? 'done',
    created: job.created,
    started: job.created,
    event: eventOf(issue, repository),
    ...(job.tokens ? { tokens: job.tokens } : {}),
    ...(job.cost !== undefined ? { cost: job.cost } : {}),
  });
}

test('issueRows classifies every run role from the configured route kind', async () => {
  const { base, config, jobs } = await setup();
  try {
    addJob(jobs, { label: 'ai:split', created: NOW - 1000 });
    addJob(jobs, { label: 'ai:plan', created: NOW - 900 });
    addJob(jobs, { label: 'ai:ready', created: NOW - 800 });
    addJob(jobs, { label: 'ai:changes', created: NOW - 700 });
    addJob(jobs, { label: 'ai:fix', created: NOW - 600 });
    addJob(jobs, { label: 'ai:conflict', created: NOW - 500 });
    addJob(jobs, { label: 'ai:review', created: NOW - 400 });
    addJob(jobs, { label: 'ai:epic', created: NOW - 300 });
    addJob(jobs, { label: 'ai:security', created: NOW - 200 });
    addJob(jobs, { label: 'ai:main-red', created: NOW - 100 });
    addJob(jobs, { label: 'ai:unknown', created: NOW - 50 });

    const issue = issueRows({ config, jobs, now: NOW }).issues[0];
    const role = (label: string) => issue.runs.find((run) => run.label === label)?.role;

    assert.equal(role('ai:split'), 'planner', 'SPLIT_LABEL on an issue route');
    assert.equal(role('ai:plan'), 'planner', 'EPIC_LABEL on an issue route');
    assert.equal(role('ai:ready'), 'worker', 'any other issue route');
    assert.equal(role('ai:changes'), 'worker', 'pull_request round');
    assert.equal(role('ai:fix'), 'worker', 'ci_failure round');
    assert.equal(role('ai:conflict'), 'worker', 'conflict round');
    assert.equal(role('ai:review'), 'reviewer', 'ci_success review');
    assert.equal(role('ai:epic'), 'reviewer', 'epic_done review');
    assert.equal(role('ai:security'), 'security_review', 'sensitive_review');
    assert.equal(role('ai:main-red'), undefined, 'a route kind without a role');
    assert.equal(role('ai:unknown'), undefined, 'an unknown label');
    assert.equal(Object.hasOwn(issue.runs.find((run) => run.label === 'ai:main-red')!, 'role'), false);
    assert.equal(Object.hasOwn(issue.runs.find((run) => run.label === 'ai:unknown')!, 'role'), false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('issueRows projects run tokens directly: sparse, zero kept, omitted when missing', async () => {
  const { base, config, jobs } = await setup();
  try {
    addJob(jobs, { label: 'ai:ready', created: NOW - 400, tokens: { prompt: 12, completion: 3 } });
    addJob(jobs, { label: 'ai:plan', created: NOW - 300, tokens: { prompt: 0, completion: 0 } });
    addJob(jobs, { label: 'ai:review', created: NOW - 200 });

    const issue = issueRows({ config, jobs, now: NOW }).issues[0];
    const run = (label: string) => issue.runs.find((entry) => entry.label === label)!;

    assert.deepEqual(run('ai:ready').tokens, { prompt: 12, completion: 3 });
    assert.deepEqual(run('ai:plan').tokens, { prompt: 0, completion: 0 });
    assert.equal(Object.hasOwn(run('ai:plan').tokens!, 'cache_read'), false, 'no zero-filled peer fields');
    assert.equal(Object.hasOwn(run('ai:review'), 'tokens'), false, 'an old job without tokens omits the field');

    // The ticket aggregate is sparse too: only reported fields, explicit zeros included, an absent field stays absent.
    assert.deepEqual(issue.usage?.tokens, { prompt: 12, completion: 3 });
    assert.equal(Object.hasOwn(issue.usage!.tokens!, 'cache_read'), false);
    assert.equal(issue.usage?.runs, 3);
    assert.equal(issue.usage?.reported, 2);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('issueRows keeps per-round metrics distinct and the round count unchanged', async () => {
  const { base, config, jobs } = await setup();
  try {
    addJob(jobs, { label: 'ai:ready', created: NOW - 500, tokens: { prompt: 100 } });
    addJob(jobs, { label: 'ai:changes', created: NOW - 400, tokens: { prompt: 200 } });
    addJob(jobs, { label: 'ai:fix', created: NOW - 300, tokens: { prompt: 300 } });
    addJob(jobs, { label: 'ai:review', created: NOW - 200, tokens: { prompt: 400 } });

    const issue = issueRows({ config, jobs, now: NOW }).issues[0];
    assert.deepEqual(
      issue.runs.map((run) => run.label),
      ['ai:review', 'ai:fix', 'ai:changes', 'ai:ready'],
      'runs stay newest first',
    );
    assert.deepEqual(
      issue.runs.map((run) => run.tokens?.prompt),
      [400, 300, 200, 100],
      'each round keeps its own tokens',
    );
    assert.equal(issue.rounds, 2, 'only the pull_request and ci_failure rounds count');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('issueRows sums each job once, keeps zeros and leaves unclassified runs out of role totals', async () => {
  const { base, config, jobs } = await setup();
  try {
    addJob(jobs, {
      label: 'ai:ready',
      created: NOW - 700,
      tokens: { prompt: 100, completion: 10, cache_read: 0 },
      cost: 1.2345,
    });
    addJob(jobs, { label: 'ai:ready', created: NOW - 650 });
    addJob(jobs, { label: 'ai:plan', created: NOW - 600, tokens: { prompt: 50 }, cost: 0.0006 });
    addJob(jobs, { label: 'ai:review', created: NOW - 500, tokens: { prompt: 0, reasoning: 0 }, cost: 0 });
    addJob(jobs, { label: 'ai:main-red', created: NOW - 400, tokens: { prompt: 7 }, cost: 0.0006 });
    addJob(jobs, { label: 'ai:unknown', created: NOW - 300, cost: 2 });
    addJob(jobs, { label: 'ai:changes', created: NOW - 200, status: 'dry', tokens: { prompt: 1 }, cost: 0.0001 });
    addJob(jobs, { label: 'ai:security', created: NOW - 100, tokens: {} });

    const issue = issueRows({ config, jobs, now: NOW }).issues[0];
    const usage = issue.usage!;

    assert.deepEqual(usage.tokens, { prompt: 158, completion: 10, cache_read: 0, reasoning: 0 });
    assert.equal(Object.hasOwn(usage.tokens!, 'cache_write'), false, 'a metric no job reported stays absent');
    assert.equal(usage.tokens!.cache_read, 0, 'an explicit zero survives the sum');
    assert.equal(usage.runs, 8, 'every job counts once, including a dry one');
    assert.equal(usage.reported, 5, 'only jobs with a token field are reported');

    assert.equal(usage.by_kind.issue.runs, 4);
    assert.equal(usage.by_kind.issue.reported, 2);
    assert.deepEqual(usage.by_kind.issue.tokens, { prompt: 150, completion: 10, cache_read: 0 });
    assert.equal(usage.by_kind.sensitive_review.reported, 0);
    assert.equal(Object.hasOwn(usage.by_kind.sensitive_review, 'tokens'), false, 'an empty metric bag is omitted');

    assert.deepEqual(issue.usage_by_role, {
      planner: { tokens: { prompt: 50 } },
      worker: { tokens: { prompt: 101, completion: 10, cache_read: 0 } },
      reviewer: { tokens: { prompt: 0, reasoning: 0 } },
    });
    for (const sum of [usage, ...Object.values(usage.by_kind)]) assert.equal(Object.hasOwn(sum, 'cost'), false);
    assert.equal(Object.hasOwn(issue.usage_by_role!, 'security_review'), false, 'a role with no metric leaves no bag');
    assert.equal(Object.hasOwn(issue.usage_by_role!, 'main_red'), false, 'an unclassified route has no role');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('issueRows shows the exact stored cost of each run, and a job with only a cost leaves no role total', async () => {
  const { base, config, jobs } = await setup();
  try {
    addJob(jobs, { label: 'ai:ready', created: NOW - 300, tokens: { prompt: 1 }, cost: 0.123456789 });
    addJob(jobs, { label: 'ai:changes', created: NOW - 200, tokens: { prompt: 2 }, cost: 0 });
    addJob(jobs, { label: 'ai:review', created: NOW - 100, cost: 4 });
    addJob(jobs, { label: 'ai:plan', created: NOW - 50 });

    const issue = issueRows({ config, jobs, now: NOW }).issues[0];
    assert.deepEqual(
      issue.runs.map((run) => [run.label, run.cost]),
      [
        ['ai:plan', null],
        ['ai:review', 4],
        ['ai:changes', 0],
        ['ai:ready', 0.123456789],
      ],
      'not rounded, zero kept, unknown is null',
    );
    assert.deepEqual(issue.usage_by_role, { worker: { tokens: { prompt: 3 } } });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('issueRows groups the same issue number in two repositories separately', async () => {
  const { base, config, jobs } = await setup();
  try {
    addJob(jobs, { label: 'ai:ready', created: NOW - 200, repository: 'owner/hello', tokens: { prompt: 10 }, cost: 1 });
    addJob(jobs, { label: 'ai:ready', created: NOW - 100, repository: 'other/repo', tokens: { prompt: 20 }, cost: 2 });

    const issues = issueRows({ config, jobs, now: NOW }).issues;
    const hello = issues.find((row) => row.issue === 'owner/hello#7')!;
    const other = issues.find((row) => row.issue === 'other/repo#7')!;
    assert.deepEqual(hello.usage!.tokens, { prompt: 10 });
    assert.deepEqual(other.usage!.tokens, { prompt: 20 });

    assert.deepEqual(
      mostExpensiveOpenIssues(issues).map((row) => [row.issue, row.tokens, row.issue_url]),
      [
        ['other/repo#7', 20, null],
        ['owner/hello#7', 10, null],
      ],
      'a real issue with no forge URL still ranks',
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('both rankings leave out closed, deleted, synthetic and tokenless rows, break ties by issue key and keep the limit', () => {
  const row = (issue: string, tokens: TokenTotals | undefined, extra: Partial<RankingRow> = {}): RankingRow => ({
    issue,
    issue_url: null,
    title: issue,
    usage: { runs: 1, ...(tokens ? { tokens } : {}) },
    ...extra,
  });
  const rows = [
    row('r#1', { prompt: 5 }),
    row('r#3', { prompt: 4, reasoning: 6 }),
    row('r#2', { completion: 10 }),
    row('r#4', undefined),
    row('r#5', { prompt: 11 }, { closed: true }),
    row('r#6', { prompt: 12 }, { state: 'deleted in the forge' }),
    row('r#7', { prompt: 13 }, { state: 'deleted' }),
    row('r#8', { prompt: 0 }),
    row('r#10', { cache_read: 500, cache_write: 500 }),
    row('r!pr9', { prompt: 100 }),
    row('r#9', { prompt: 14 }, { runs: [{ status: 'deleted' }] }),
  ];
  const all = [
    ['r#2', 10],
    ['r#3', 10],
    ['r#1', 5],
  ];
  for (const rank of [expensiveIssues, mostExpensiveOpenIssues]) {
    assert.deepEqual(
      rank(rows).map((entry) => [entry.issue, entry.tokens]),
      all,
    );
    assert.deepEqual(
      rank(rows, 2).map((entry) => entry.issue),
      ['r#2', 'r#3'],
    );
    assert.deepEqual(rank([]), [], 'an empty snapshot ranks nothing');
    const many = Array.from({ length: 12 }, (_, i) => row('r#' + (20 + i), { prompt: i + 1 }));
    assert.equal(rank(many).length, 10, 'ten rows by default');
  }
});

test('issueRows supplies the open-issue ranking without a forge read', async () => {
  const { base, config, jobs } = await setup();
  try {
    addJob(jobs, { label: 'ai:ready', created: NOW - 900, issue: 9, tokens: { prompt: 50 } });
    jobs.markClosed('owner/hello#9');
    addJob(jobs, { label: 'ai:ready', created: NOW - 800, issue: 10, tokens: { prompt: 40 } });
    jobs.markDeletedInForge('owner/hello#10', NOW);
    addJob(jobs, { label: 'ai:ready', created: NOW - 700, issue: 11, status: 'deleted', tokens: { prompt: 30 } });
    addJob(jobs, { label: 'ai:ready', created: NOW - 600, issue: 8, cost: 90 });
    addJob(jobs, {
      label: 'ai:ready',
      created: NOW - 500,
      issue: 7,
      repository: 'other/repo',
      tokens: { prompt: 2 },
      cost: 60,
    });
    addJob(jobs, { label: 'ai:ready', created: NOW - 400, issue: 7, tokens: { prompt: 5 }, cost: 1 });
    jobs.add({
      key: 'owner/hello!pr7:ai:main-red:abcdef12',
      label: 'ai:main-red',
      status: 'done',
      created: NOW - 300,
      started: NOW - 300,
      tokens: { prompt: 100 },
      event: eventOf(7),
    });

    const issues = issueRows({ config, jobs, now: NOW }).issues;
    for (const rank of [expensiveIssues, mostExpensiveOpenIssues])
      assert.deepEqual(
        rank(issues).map((row) => [row.issue, row.tokens]),
        [
          ['owner/hello#7', 5],
          ['other/repo#7', 2],
        ],
        'tokens decide, not the higher cost',
      );
    assert.ok(
      issues.some((row) => row.issue === 'owner/hello!pr7'),
      'the synthetic row is in the snapshot',
    );
    assert.ok(issues.some((row) => row.issue === 'owner/hello#9' && row.closed));
    assert.ok(issues.some((row) => row.issue === 'owner/hello#11' && row.state === 'deleted'));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
