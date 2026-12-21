// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { SIZE_FILES, SIZE_STEPS, splitViolations, TicketPreflight, ticketViolations } from '#src/agent/preflight.js';
import { loadConfig } from '#src/config.js';
import { JobStore } from '#src/store/jobs.js';

const PLANNER = '11111111-1111-4111-8111-111111111111';
const WORKER = '22222222-2222-4222-8222-222222222222';
const repo = 'owner/hello';
const quiet = { error() {} };
const plan = { id: 'ai:plan', name: 'ai:plan' };
const human = { id: 'ai:needs-human', name: 'ai:needs-human' };
const ready = { id: 'ai:ready', name: 'ai:ready' };
let dir;

const env = (extra = {}) => ({
  FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
  OPENHANDS_API_URL: 'http://openhands:8000/',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  ALLOWED_REPOS: repo,
  LABEL_ROUTES: JSON.stringify({
    'ai:plan': { profile: PLANNER, tier: 'strong' },
    'ai:ready': { profile: WORKER, tier: 'free' },
  }),
  ERROR_RETRIES: '0',
  AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL',
  FORGE_TOKEN: 'tok-secret-value',
  FORGE_URL: 'https://forge.example',
  DATA_FILE: join(dir, 'deliveries.json'),
  HUMAN_LOGIN: 'marcel',
  ...extra,
});

const rulesOf = (found) => found.map((violation) => violation.rule);
const blockingRules = (found, block = [2, 3]) => splitViolations(found, block).blocking.map((v) => v.rule);

// A worker ticket within the budget: three files, six steps, a runnable acceptance command.
function ticket({ files = 3, steps = 6, bullets = false } = {}) {
  const fileNames = Array.from({ length: files }, (_, i) => '- `src/f' + i + '.ts`');
  const stepLines = Array.from({ length: steps }, (_, i) =>
    bullets ? '- Do part ' + (i + 1) + '.' : i + 1 + '. Do part ' + (i + 1) + '.',
  );
  return [
    '## Goal',
    'One change.',
    '',
    '## Files',
    ...fileNames,
    '',
    '## Steps',
    ...stepLines,
    '',
    '## Acceptance',
    '```sh',
    'npm test -- a',
    '```',
  ].join('\n');
}

test('a ticket with three files and six steps is within the size budget', async () => {
  assert.equal(SIZE_FILES, 3);
  assert.equal(SIZE_STEPS, 6);
  assert.deepEqual(rulesOf(await ticketViolations(ticket())), []);
});

test('a ticket that lists four files is over the size budget, and the finding always blocks', async () => {
  const found = await ticketViolations(ticket({ files: 4 }));
  assert.deepEqual(rulesOf(found), [7]);
  assert.equal(found[0].text, 'the Files list names 4 files, the budget is 3');
  assert.deepEqual(blockingRules(found, []), [7]);
  assert.deepEqual(blockingRules(found, [1, 2, 3, 4]), [7]);
  assert.equal(found[0].scope, undefined, 'the size rule is not a scope rule');
});

test('a ticket with seven numbered steps is over the size budget, and bulleted steps are counted the same way', async () => {
  const numbered = await ticketViolations(ticket({ steps: 7 }));
  assert.deepEqual(rulesOf(numbered), [7]);
  assert.equal(numbered[0].text, 'the Steps have 7 steps, the budget is 6');
  const bulleted = await ticketViolations(ticket({ steps: 7, bullets: true }));
  assert.deepEqual(rulesOf(bulleted), [7]);
  assert.equal(bulleted[0].text, 'the Steps have 7 steps, the budget is 6');
});

test('a ticket over both budgets gets one size finding per measure, and six steps are not over', async () => {
  const found = await ticketViolations(ticket({ files: 5, steps: 6 }));
  assert.deepEqual(rulesOf(found), [7]);
  const both = await ticketViolations(ticket({ files: 4, steps: 9 }));
  assert.deepEqual(rulesOf(both), [7, 7]);
});

// The planner: an over-budget ticket that is not a slice of a split goes back to ai:plan, with a comment that names the count.
async function preflightWith(body, { config = {}, marked = [], labels = [ready] } = {}) {
  const jobs = new JobStore(join(dir, 'jobs-' + Math.random().toString(36).slice(2) + '.json'));
  await jobs.load();
  for (const number of marked) jobs.recordExhaustionSplit(repo, number);
  const comments = [];
  const removed = [];
  const added = [];
  const created = [];
  const forge = {
    async addComment(repository, number, text) {
      comments.push({ number, text });
    },
    async labelsOf() {
      return labels;
    },
    async removeLabel(repository, number, label) {
      removed.push(label.name);
    },
    async findOrCreateLabel(repository, name) {
      created.push(name);
      return { id: name, name };
    },
    async addLabels(repository, number, list) {
      added.push(...list.map((entry) => entry.name));
    },
    async listPulls() {
      return [];
    },
    async getIssue(repository, number) {
      return { number, state: 'open', body: '' };
    },
    async listComments() {
      return [];
    },
    async agentLogin() {
      return null;
    },
  };
  const loaded = loadConfig(
    env({
      SPLIT_LABEL: plan.name,
      NEEDS_HUMAN_LABEL: human.name,
      BLOCKED_LABEL: 'operator:required',
      SPLIT_DEPTH: '1',
      ...config,
    }),
  );
  const preflight = new TicketPreflight({
    config: loaded,
    jobs,
    forge,
    logger: quiet,
    now: () => 1000,
    tell: () => {},
  });
  const event = {
    type: 'issues.labeled',
    repository: { full_name: repo, default_branch: 'main' },
    issue: { number: 57, title: 'Oversized', body },
    label: ready.name,
  };
  const rejected = await preflight.rejects(event, ready.name);
  return { rejected, comments, removed, added, created, jobs };
}

test('an over-budget worker ticket goes back to the planner with a comment that names the count, before any run', async () => {
  const t = await preflightWith(ticket({ files: 4 }));
  assert.equal(t.rejected, true);
  assert.equal(t.comments.length, 1);
  assert.match(t.comments[0].text, /rule 7: the Files list names 4 files, the budget is 3/);
  assert.match(t.comments[0].text, /It goes back to the planner \(ai:plan\)/);
  assert.deepEqual(t.removed, [ready.name]);
  assert.deepEqual(t.added, [plan.name]);
  assert.deepEqual(t.created, [plan.name]);
});

test('a ticket within the budget is not rejected by the size rule and writes nothing', async () => {
  const t = await preflightWith(ticket());
  assert.equal(t.rejected, false);
  assert.deepEqual(t.comments, []);
  assert.deepEqual(t.added, []);
});

test('an over-budget slice of a split that reached SPLIT_DEPTH gets ai:needs-human and no planner label', async () => {
  // Part of #56 is an exhausted split, and SPLIT_DEPTH=1 is reached by this ticket: the planner does not get it again.
  const body = ticket({ steps: 7 }) + '\n\nPart of #56\n';
  const t = await preflightWith(body, { marked: [56] });
  assert.equal(t.rejected, true);
  assert.equal(t.comments.length, 1);
  assert.match(t.comments[0].text, /the Steps have 7 steps, the budget is 6/);
  assert.match(t.comments[0].text, /reached SPLIT_DEPTH, so the planner does not get it again/);
  assert.deepEqual(t.added, [human.name]);
  assert.ok(!t.created.includes(plan.name));
});

test('an over-budget slice below SPLIT_DEPTH still goes back to the planner', async () => {
  const body = ticket({ steps: 7 }) + '\n\nPart of #56\n';
  const t = await preflightWith(body, { marked: [] });
  assert.equal(t.rejected, true);
  assert.deepEqual(t.added, [plan.name]);
});

test('SPLIT_DEPTH=0 never stops an over-budget ticket from going to the planner', async () => {
  const body = ticket({ files: 4 }) + '\n\nPart of #56\n';
  const t = await preflightWith(body, { marked: [56], config: { SPLIT_DEPTH: '0' } });
  assert.equal(t.rejected, true);
  assert.deepEqual(t.added, [plan.name]);
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-size-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
