// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import {
  DEFAULT_SIZE_FILES,
  DEFAULT_SIZE_STEPS,
  iterationLimitOf,
  iterationStep,
  splitViolations,
  TicketPreflight,
  ticketViolations,
  visibleExtensionTarget,
} from '#src/agent/preflight.js';
import { loadConfig } from '#src/config.js';
import { JobStore } from '#src/store/jobs.js';
import { parseFactoryProfiles } from '#src/runtime/config/factory-profiles.js';
import { CheckRegistry } from '#src/runtime/extensions.js';
import { agentPull, buildWatched, ESCALATE, event, starts } from './helpers/direct.ts';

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
  assert.equal(DEFAULT_SIZE_FILES, 3);
  assert.equal(DEFAULT_SIZE_STEPS, 6);
  const config = loadConfig(env());
  assert.equal(config.ticketSizeFiles, 3);
  assert.equal(config.ticketSizeSteps, 6);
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

test('the size budget comes from TICKET_SIZE_FILES and TICKET_SIZE_STEPS, and a raised budget lets a bigger ticket pass', async () => {
  const config = loadConfig(env({ TICKET_SIZE_FILES: '5', TICKET_SIZE_STEPS: '8' }));
  assert.equal(config.ticketSizeFiles, 5);
  assert.equal(config.ticketSizeSteps, 8);
  assert.deepEqual(rulesOf(await ticketViolations(ticket({ files: 4 }))), [7], 'the default still rejects four files');
  const budget = { files: config.ticketSizeFiles, steps: config.ticketSizeSteps };
  assert.deepEqual(rulesOf(await ticketViolations(ticket({ files: 5, steps: 8 }), undefined, budget)), []);
  assert.deepEqual(rulesOf(await ticketViolations(ticket({ files: 6 }), undefined, budget)), [7]);
  const t = await preflightWith(ticket({ files: 4 }), { config: { TICKET_SIZE_FILES: '4' } });
  assert.equal(t.rejected, false, 'four files within a budget of four start as before');
});

test('an invalid TICKET_SIZE_FILES stops the start with a clear message', () => {
  assert.throws(
    () => loadConfig(env({ TICKET_SIZE_FILES: '0' })),
    /TICKET_SIZE_FILES must be an integer between 1 and 50/,
  );
  assert.throws(
    () => loadConfig(env({ TICKET_SIZE_STEPS: 'many' })),
    /TICKET_SIZE_STEPS must be an integer between 1 and 50/,
  );
});

test('the first iteration-limit end extends the next run only while a visible target exists', () => {
  const base = { escalated: false, hasEscalation: true };
  assert.equal(iterationStep({ ...base, ends: 1, visibleTarget: true }), 'extend');
  assert.equal(
    iterationStep({ ...base, ends: 1, visibleTarget: false }),
    null,
    'no target: the ticket goes on as before',
  );
});

test('the second iteration-limit end runs once on the stronger route, and a third end does not switch again', () => {
  assert.equal(iterationStep({ ends: 2, visibleTarget: false, escalated: false, hasEscalation: true }), 'escalate');
  assert.equal(iterationStep({ ends: 2, visibleTarget: false, escalated: false, hasEscalation: false }), null);
  assert.equal(iterationStep({ ends: 2, visibleTarget: false, escalated: true, hasEscalation: true }), null);
  assert.equal(iterationStep({ ends: 3, visibleTarget: true, escalated: true, hasEscalation: true }), null);
});

test('an extended run starts with twice its route limit, and every other run with the limit of its route', () => {
  assert.equal(iterationLimitOf(100, { max_iterations_extended: true }), 200);
  assert.equal(iterationLimitOf(100, {}), 100);
});

// The conversations started for the worker profile, in order.
const workerStarts = () => starts().filter((call) => call.body.agent_profile_id === WORKER);

test('a visible target is an open pull request of the ticket that lists one of its Files', async () => {
  const body = ticket({ files: 1 });
  const logs = [];
  const logger = { error: (...args) => logs.push(args.join(' ')) };
  const forge = (pulls, changed) => ({
    async listPulls() {
      return pulls;
    },
    async pullFiles() {
      return changed;
    },
  });
  const listed = [{ filename: 'src/f0.ts' }];
  assert.equal(await visibleExtensionTarget(forge([agentPull(70, 57)], listed), logger, repo, 57, body), true);
  assert.equal(
    await visibleExtensionTarget(forge([agentPull(70, 57)], [{ filename: 'src/other.ts' }]), logger, repo, 57, body),
    false,
    'a pull request that changes none of the Files is no target',
  );
  assert.equal(await visibleExtensionTarget(forge([agentPull(71, 58)], listed), logger, repo, 57, body), false);
  const failing = {
    async listPulls() {
      throw new Error('forge is down');
    },
  };
  assert.equal(await visibleExtensionTarget(failing, logger, repo, 57, body), false, 'a failed read is no target');
  assert.ok(logs.some((line) => /could not read the pull request/.test(line)));
});

test('a worker issue run that ends with max_iterations gets one more run with twice its limit when its open pull request lists one of the Files', async () => {
  const t = await buildWatched(
    { SPLIT_LABEL: 'ai:plan' },
    { forgeRoutes: { '/pulls': [agentPull(70, 57)], '/pulls/70/files': [{ filename: 'src/f0.ts' }] } },
  );
  await t.dispatcher.enqueue(
    event('ai:ready', 57, { issue: { number: 57, title: 'T', body: ticket({ files: 1 }), labels: [] } }),
  );
  await t.finish('max_iterations');
  const extended = t.jobs.list().find((job) => job.max_iterations_extended);
  assert.ok(extended, 'the next run is queued');
  assert.notEqual(extended.status, 'failed');
  assert.deepEqual(
    t.jobs.list().map((job) => job.label),
    ['ai:ready', 'ai:ready'],
    'the ticket is not sent to the planner',
  );
  assert.match(t.comments()[0], /gets twice its iteration limit, once/);
  await t.dispatcher.tick();
  assert.equal(workerStarts().at(-1).body.max_iterations, 200);
});

test('a run that used up its iterations gets no doubled run when its factory profile leaves no room for it', async () => {
  const t = await buildWatched(
    { SPLIT_LABEL: 'ai:plan' },
    { forgeRoutes: { '/pulls': [agentPull(70, 57)], '/pulls/70/files': [{ filename: 'src/f0.ts' }] } },
  );
  t.dispatcher.config.factoryProfiles = parseFactoryProfiles(
    {
      profiles: [{ id: 'standard', version: 1, max_iterations: 150 }],
      factories: [{ repository: 'owner/hello', profile: 'standard' }],
    },
    new CheckRegistry(),
  );
  await t.dispatcher.enqueue(
    event('ai:ready', 57, { issue: { number: 57, title: 'T', body: ticket({ files: 1 }), labels: [] } }),
  );
  await t.finish('max_iterations');
  assert.equal(t.jobs.list().filter((job) => job.max_iterations_extended).length, 0);
});

test('after the extended run ends with max_iterations again, the third run goes on the escalate_to route, and its end goes to the planner as before', async () => {
  const labelRoutes = {
    'ai:plan': { profile: PLANNER, tier: 'strong' },
    'ai:ready': { profile: WORKER, tier: 'free', escalate_to: 'ai:escalate' },
    'ai:escalate': { profile: ESCALATE, tier: 'strong' },
  };
  const t = await buildWatched(
    { SPLIT_LABEL: 'ai:plan' },
    { labelRoutes, forgeRoutes: { '/pulls': [agentPull(70, 57)], '/pulls/70/files': [{ filename: 'src/f0.ts' }] } },
  );
  await t.dispatcher.enqueue(
    event('ai:ready', 57, { issue: { number: 57, title: 'T', body: ticket({ files: 1 }), labels: [] } }),
  );
  await t.finish('max_iterations');
  await t.dispatcher.tick();
  await t.finish('max_iterations');
  const escalated = t.jobs.list().find((job) => job.escalated);
  assert.equal(escalated.escalated_after, 'max_iterations');
  await t.dispatcher.tick();
  assert.equal(workerStarts().length, 2, 'the first two runs ran on the worker profile');
  assert.equal(starts().at(-1).body.agent_profile_id, ESCALATE, 'the third run runs on the stronger route');
  assert.equal(starts().at(-1).body.max_iterations, 100, 'with the limit of its own route, not doubled');
  await t.finish('max_iterations');
  assert.equal(t.jobs.list().filter((job) => job.label === 'ai:ready').length, 3, 'no fourth worker run is queued');
  assert.match(t.comments().at(-1), /the ticket was sent to the planner to be split/);
});

test('a worker issue run that ends with max_iterations without a visible target goes to the planner as before, with no extra run', async () => {
  const t = await buildWatched({ SPLIT_LABEL: 'ai:plan' }, { forgeRoutes: { '/pulls': [] } });
  await t.dispatcher.enqueue(
    event('ai:ready', 57, { issue: { number: 57, title: 'T', body: ticket({ files: 1 }), labels: [] } }),
  );
  await t.finish('max_iterations');
  assert.match(t.comments()[0], /so the ticket is probably too big for one run/);
  assert.equal(t.jobs.list().filter((job) => job.max_iterations_extended || job.escalated).length, 0);
  assert.equal(workerStarts().length, 1, 'the worker ran once');
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-size-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
