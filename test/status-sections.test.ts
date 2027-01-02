// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { breakersSection } from '#src/server/status/breakers.js';
import { issueRows } from '#src/server/status/jobs.js';
import { summarySection } from '#src/server/status/tiers.js';
import { workspaceSection } from '#src/server/status/workspace.js';
import { humanWaitRows, statusInputsOf } from '#src/server/status.js';
import { JobStore } from '#src/store/jobs.js';

const WORKER = '22222222-2222-4222-8222-222222222222';
const repo = 'owner/hello';
const NOW = Date.parse('2026-11-18T12:00:00Z');

async function setup() {
  const base = await mkdtemp(join(tmpdir(), 'forgehands-sections-'));
  const config = loadConfig({
    FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
    OPENHANDS_API_URL: 'http://openhands:8000/',
    OPENHANDS_API_KEY: 'k'.repeat(24),
    ALLOWED_REPOS: repo,
    LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: WORKER, tier: 'free' } }),
    DATA_FILE: join(base, 'deliveries.json'),
  });
  const jobs = new JobStore(join(base, 'jobs.json'));
  jobs.add({
    key: repo + '#7:ai:ready',
    label: 'ai:ready',
    status: 'running',
    created: NOW - 1000,
    started: NOW - 500,
    event: { repository: { full_name: repo }, issue: { number: 7, title: 'Seven' } },
  });
  return { base, config, jobs };
}

test('issueRows lists a ticket with its runs from plain inputs, without a dispatcher', async () => {
  const t = await setup();
  try {
    const { issues, hidden, closed } = issueRows({ config: t.config, jobs: t.jobs, now: NOW });
    assert.equal(hidden, 0);
    assert.equal(closed.size, 0);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].issue, repo + '#7');
    assert.equal(issues[0].state, 'worker running');
    assert.equal(issues[0].runs[0].status, 'running');
  } finally {
    await rm(t.base, { recursive: true, force: true });
  }
});

test('breakersSection reports a closed clone breaker and one provider breaker per route tier', async () => {
  const t = await setup();
  try {
    const section = breakersSection(t.config, t.jobs, NOW);
    assert.equal(section.clone_breaker.state, 'closed');
    assert.deepEqual(Object.keys(section.provider_breakers), ['free']);
    assert.equal(section.provider_breakers.free.state, 'closed');
  } finally {
    await rm(t.base, { recursive: true, force: true });
  }
});

test('summarySection leaves dry jobs out and counts a started run in the week and month windows of its tier', async () => {
  const t = await setup();
  try {
    t.jobs.add({
      key: repo + '#8:ai:ready',
      label: 'ai:ready',
      status: 'dry',
      created: NOW - 2000,
      started: NOW - 1500,
      finished: NOW - 1000,
      event: { repository: { full_name: repo }, issue: { number: 8, title: 'Dry' } },
    });
    const summary = summarySection(t.config, t.jobs, NOW);
    assert.deepEqual(Object.keys(summary), [repo]);
    assert.equal(summary[repo].tiers.free.last_7_days.started, 1);
    assert.equal(summary[repo].tiers.free.last_30_days.started, 1);
  } finally {
    await rm(t.base, { recursive: true, force: true });
  }
});

test('summarySection publishes the tokens a window spent per repository, with unreported counters left null', async () => {
  const t = await setup();
  try {
    t.jobs.add({
      key: repo + '#8:ai:ready',
      label: 'ai:ready',
      status: 'done',
      created: NOW - 900,
      started: NOW - 800,
      finished: NOW - 700,
      tokens: { prompt: 100, completion: 20, cache_read: 50, cache_write: 0, reasoning: 3 },
      cost: 0.25,
      event: { repository: { full_name: repo }, issue: { number: 8, title: 'Eight' } },
    });
    t.jobs.add({
      key: repo + '#9:ai:ready',
      label: 'ai:ready',
      status: 'done',
      created: NOW - 800,
      started: NOW - 700,
      finished: NOW - 600,
      tokens: { prompt: 5, cache_read: 1 },
      event: { repository: { full_name: repo }, issue: { number: 9, title: 'Nine' } },
    });
    const summary = summarySection(t.config, t.jobs, NOW);
    assert.deepEqual(summary[repo].last_7_days.tokens, { prompt: 105, completion: 20, reasoning: 3, total: 128 });
    assert.equal(
      Object.hasOwn(summary[repo].last_7_days, 'cost'),
      false,
      'the window has no total of the reported cost',
    );
    assert.equal(summary[repo].last_30_days.tokens.total, 128);
  } finally {
    await rm(t.base, { recursive: true, force: true });
  }
});

test('summarySection gives null tokens for a window in which no run reported a spent counter', async () => {
  const t = await setup();
  try {
    const summary = summarySection(t.config, t.jobs, NOW);
    assert.equal(summary[repo].last_7_days.tokens, null);
    assert.equal(summary[repo].last_30_days.tokens, null);
  } finally {
    await rm(t.base, { recursive: true, force: true });
  }
});

test('workspaceSection reads the state of its source, and says null without one', () => {
  assert.equal(workspaceSection({ state: () => null }), null);
});

test('statusInputsOf shows an inbox question always, and other inbox entries only for tickets the operator has not taken over', async () => {
  const t = await setup();
  try {
    const entry = (issue, reason) => ({ repository: 'Owner/Hello', issue, pr: null, since: 1, reason, title: 't' });
    t.jobs.operatorTickets.set('owner/hello#2', {});
    const host = {
      jobs: t.jobs,
      dry: undefined,
      now: () => NOW,
      reminder: { waiting: new Map([['k', entry(1, 'reminder')]]) },
      operatorWaiting: () => [entry(5, 'operator')],
      operatorInboxWaiting: () => [entry(2, 'inbox'), entry(2, 'operator_question'), entry(3, 'inbox')],
      workspace: { state: () => null },
      idleReporter: { idleState: () => null },
      merger: { decisions: new Map() },
      preflight: null,
    };
    const inputs = statusInputsOf(host, t.config, true);
    assert.deepEqual(
      inputs.waiting.map((w) => [w.issue, w.reason]),
      [
        [1, 'reminder'],
        [5, 'operator'],
        [2, 'operator_question'],
        [3, 'inbox'],
      ],
    );
    assert.equal(inputs.all, true);
    assert.equal(inputs.now, NOW);
  } finally {
    await rm(t.base, { recursive: true, force: true });
  }
});

test('an epic gap of a closed ticket is not listed as waiting for a human, whatever the spelling of the repository', async () => {
  const t = await setup();
  try {
    // The ticket is closed when every job of it is archived; the gap record keeps the repository as it was written.
    t.jobs.add({
      key: 'owner/hello#9:ai:ready',
      label: 'ai:ready',
      status: 'done',
      created: NOW - 5000,
      finished: NOW - 4000,
      archived_view: true,
      event: { repository: { full_name: repo }, issue: { number: 9, title: 'Epic' } },
    });
    t.jobs.epicGaps.set('owner/hello#9', {
      repository: 'Owner/Hello',
      issue: 9,
      sha: null,
      at: NOW,
      replans: 1,
      human: true,
      reason: 'open sub-issues',
    });
    const rows = humanWaitRows(t.config, t.jobs, []);
    assert.deepEqual(
      rows.filter((row) => row.issue === 9),
      [],
    );
  } finally {
    await rm(t.base, { recursive: true, force: true });
  }
});
