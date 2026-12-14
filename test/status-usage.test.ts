import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { issueRows } from '../src/server/status/jobs.ts';
import { expensiveIssues, issueUsage } from '../src/server/status.ts';
import { JobStore } from '../src/store/jobs.ts';
import type { DirectConfig, ForgeEvent, JobStatus, TokenTotals } from '../src/types.ts';

const t = (prompt: number, completion: number) => ({ prompt, completion, cache_read: 5, cache_write: 0, reasoning: 1 });

test('issueUsage sums reported runs per kind and keeps missing values null', () => {
  const usage = issueUsage([
    { kind: 'issue', tokens: t(100, 10), cost: null },
    { kind: 'ci_success', tokens: null, cost: null },
    { kind: 'issue', tokens: t(50, 5), cost: 0.5 },
  ]);
  assert.deepEqual(usage.tokens, { prompt: 150, completion: 15, cache_read: 10, cache_write: 0, reasoning: 2 });
  assert.equal(usage.cost, 0.5);
  assert.equal(usage.runs, 3);
  assert.equal(usage.reported, 2);
  assert.equal(usage.by_kind.ci_success.tokens, null);
  assert.equal(usage.by_kind.ci_success.cost, null);
  assert.equal(usage.by_kind.issue.reported, 2);
});

test('issueUsage without any report is null, not 0', () => {
  const usage = issueUsage([{ kind: 'issue', tokens: null, cost: null }]);
  assert.equal(usage.tokens, null);
  assert.equal(usage.cost, null);
});

test('expensiveIssues lists open tickets with tokens, most first, at most the limit', () => {
  const mk = (issue: string, tokens: ReturnType<typeof t> | null, closed?: true) => ({
    issue,
    issue_url: null,
    title: issue,
    rounds: 1,
    ...(closed ? { closed } : {}),
    usage: issueUsage([{ kind: 'issue', tokens, cost: null }]),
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

function eventOf(number: number): ForgeEvent {
  return {
    type: 'issues.labeled',
    source: 'forgejo',
    repository: { full_name: repo, clone_url: null, html_url: null, default_branch: null },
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
  status?: JobStatus;
  tokens?: TokenTotals;
};

function addJob(jobs: JobStore, job: AddJob): void {
  const issue = job.issue ?? 7;
  jobs.add({
    key: `${repo}#${issue}:${job.label}`,
    label: job.label,
    status: job.status ?? 'done',
    created: job.created,
    started: job.created,
    event: eventOf(issue),
    ...(job.tokens ? { tokens: job.tokens } : {}),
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

    // The existing aggregation still counts only the runs that reported tokens, and sums them with missing fields as zero.
    assert.deepEqual(issue.usage.tokens, { prompt: 12, completion: 3, cache_read: 0, cache_write: 0, reasoning: 0 });
    assert.equal(issue.usage.runs, 3);
    assert.equal(issue.usage.reported, 2);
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
