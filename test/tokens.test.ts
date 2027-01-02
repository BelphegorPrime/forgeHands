// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// Token metrics: the tokens of a run's conversations (OpenHands' stats, every LLM call of every usage id) are counted when the run ends, per
// repository, the tier it really ran on, the route kind and the type; the ledger keeps the totals and /status.json the 7-day sums per tier.

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { parseAttemptUsage } from '#src/agent/attempt-usage.js';
import { Dispatcher, tokenUsage } from '#src/agent/dispatch.js';
import { conversationCost } from '#src/agent/run-states.js';
import { loadConfig } from '#src/config.js';
import { metrics } from '#src/metrics.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { buildStatus, issueUsage } from '#src/server/status.js';
import { JobStore } from '#src/store/jobs.js';

const WORKER = '22222222-2222-4222-8222-222222222222';
const CHANGES = '44444444-4444-4444-8444-444444444444';
const repo = 'owner/hello';
const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;
const ROUTES = {
  'ai:ready': { profile: WORKER, tier: 'free', max_iterations: 40 },
  'ai:cheap': { profile: WORKER, tier: 'cheap', max_iterations: 40 },
  'ai:changes': { profile: CHANGES, tier: 'free', max_iterations: 90, on: 'pull_request' },
};
let dir;
let clock;
let n = 0;

const env = () => ({
  FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
  OPENHANDS_API_URL: 'http://openhands:8000/',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  ALLOWED_REPOS: repo,
  LABEL_ROUTES: JSON.stringify(ROUTES),
  UPDATE_BRANCHES: '0',
  AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL',
  FORGE_TOKEN: 'tok-secret-value',
  FORGE_URL: 'https://forge.example',
  ERROR_RETRIES: '1',
  DATA_FILE: join(dir, 'deliveries.json'),
});

// One LLM call of a conversation, as OpenHands reports it.
const call = (prompt, completion, cache = 0, reasoning = 0, cacheWrite = 0) => ({
  prompt_tokens: prompt,
  completion_tokens: completion,
  cache_read_tokens: cache,
  cache_write_tokens: cacheWrite,
  reasoning_tokens: reasoning,
});

// OpenHands: each conversation has a state, a usage (stats.usage_to_metrics) and can answer a read with an error (`failRead`).
function openhands() {
  const world = { states: {}, usage: {}, failRead: false, failStart: false, started: 0 };
  world.send = async (url, request) => {
    const path = new URL(url).pathname;
    const reply = (status, value) => ({ ok: status >= 200 && status < 300, status, json: async () => value });
    if (request.method === 'POST' && path === '/api/conversations') {
      if (world.failStart) return reply(503, {});
      world.started += 1;
      return reply(201, { id: 'conv-' + world.started });
    }
    const [, id, action] = /^\/api\/conversations\/([^/]+)(?:\/(.+))?$/.exec(path) || [];
    if (!id) return reply(404, {});
    if (request.method === 'GET' && !action) {
      if (world.failRead) return reply(500, {});
      return reply(200, {
        execution_status: world.states[id] || 'running',
        stats: { usage_to_metrics: world.usage[id] || {} },
      });
    }
    // A recent action is a live model, so the silence check does not take over the timeout cases in this file.
    if (action === 'events/search')
      return reply(200, { items: [{ kind: 'ActionEvent', timestamp: new Date(clock).toISOString() }] });
    return reply(200, {});
  };
  return world;
}

// Forgejo: reads answer an empty list.
const forgeSend = async (url, request) => {
  const reply = (value) => ({ ok: true, status: 200, json: async () => value });
  // A pull request read carries its base, the default branch here.
  if (request.method === 'GET' && new URL(url).pathname.endsWith('/pulls/34')) return reply({ base: { ref: 'main' } });
  return reply(request.method === 'GET' ? [] : { id: 77 });
};

async function setup(sendForge = forgeSend, overrides = {}) {
  const config = loadConfig({ ...env(), ...overrides });
  const jobs = new JobStore(join(dir, 'jobs-' + n++ + '.json'));
  await jobs.load();
  const oh = openhands();
  const send = (url, request) =>
    String(url).startsWith('https://forge.example/') ? sendForge(url, request) : oh.send(url, request);
  const logger = { error() {} };
  const dispatcher = createDispatcher(config, jobs, send, logger, () => clock);
  return { config, jobs, dispatcher, oh, send };
}

const event = (label, number = 57) => ({
  type: 'issues.labeled',
  label,
  repository: { full_name: repo, clone_url: 'https://forge.example/owner/hello.git', default_branch: 'main' },
  issue: {
    number,
    title: 'T',
    body: 'B',
    html_url: 'https://forge.example/owner/hello/issues/' + number,
    labels: [label],
  },
  sender: { login: 'marcel' },
});
// A running job on a conversation, inserted directly (a round of a pull request: it ends without a delivery check).
function addRunning(t, label, conversation, patch = {}) {
  return t.jobs.add({
    key: repo + '#26:' + label,
    label,
    event: { ...event(label, 26), pull_request: { number: 34, head_ref: 'ai/issue-26', html_url: null }, label },
    status: 'running',
    created: clock,
    started: clock,
    conversation_id: conversation,
    attempts: 0,
    ...patch,
  });
}
const counter = (labels) => {
  const key =
    'forgehands_tokens_total{' +
    Object.entries(labels)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => k + '="' + v + '"')
      .join(',') +
    '}';
  return metrics.counters.get(key) || 0;
};
const tokens = (type, extra = {}) => counter({ kind: 'pull_request', repository: repo, tier: 'free', type, ...extra });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-tokens-'));
  clock = 1_000_000;
  metrics.reset();
});
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

test('the counters add up the LLM calls of two usage ids, per type, when the run ends', async () => {
  const t = await setup();
  const job = addRunning(t, 'ai:changes', 'conv-r1');
  t.oh.usage['conv-r1'] = {
    default: { token_usages: [call(1000, 100, 400, 0, 7), call(1200, 150, 900, 30, 0)] },
    condenser: { token_usages: [call(300, 20, 0, 5, 3)] },
  };
  clock += 5 * MINUTE;
  await t.dispatcher.tick();
  assert.equal(job.status, 'running', 'a running conversation adds nothing yet');
  assert.equal(tokens('prompt'), 0);
  t.oh.states['conv-r1'] = 'finished';
  await t.dispatcher.tick();
  assert.equal(job.status, 'done');
  assert.equal(tokens('prompt'), 2500);
  assert.equal(tokens('completion'), 270);
  assert.equal(tokens('cache_read'), 1300);
  assert.equal(tokens('reasoning'), 35);
  assert.deepEqual(job.tokens, { prompt: 2500, completion: 270, cache_read: 1300, cache_write: 10, reasoning: 35 });
  assert.deepEqual(job.tokens_seen, {
    prompt: 2500,
    completion: 270,
    cache_read: 1300,
    cache_write: 10,
    reasoning: 35,
  });
});

test('the tier of a fallback run is the tier it really ran on, and the kind is the route kind', async () => {
  const t = await setup();
  addRunning(t, 'ai:changes', 'conv-f1', { fell_back: 'ai:cheap' });
  t.oh.usage['conv-f1'] = { default: { token_usages: [call(50, 5)] } };
  t.oh.states['conv-f1'] = 'finished';
  clock += MINUTE;
  await t.dispatcher.tick();
  assert.equal(counter({ kind: 'pull_request', repository: repo, tier: 'cheap', type: 'prompt' }), 50);
  assert.equal(tokens('prompt'), 0, 'nothing is counted on the own route tier');
});

test('a conversation read that fails adds nothing, and the next good read counts the run', async () => {
  const t = await setup();
  const job = addRunning(t, 'ai:changes', 'conv-e1');
  t.oh.usage['conv-e1'] = { default: { token_usages: [call(70, 7)] } };
  t.oh.states['conv-e1'] = 'finished';
  t.oh.failRead = true;
  clock += MINUTE;
  await t.dispatcher.tick();
  assert.equal(job.status, 'running');
  assert.equal(tokens('prompt'), 0);
  t.oh.failRead = false;
  await t.dispatcher.tick();
  assert.equal(job.status, 'done');
  assert.equal(tokens('prompt'), 70);
});

test('a failed read at timeout counts live observations beyond a legacy checkpoint', async () => {
  const t = await setup();
  const conversation = 'conv-legacy';
  const job = addRunning(t, 'ai:changes', conversation, {
    tokens: { prompt: 90, completion: 6 },
    tokens_seen: { prompt: 30 },
  });
  t.oh.usage[conversation] = { default: { token_usages: [{ prompt_tokens: 35, completion_tokens: 2 }] } };
  await t.dispatcher.tick();
  assert.deepEqual(job.tokens, { prompt: 95, completion: 8 });
  assert.deepEqual(job.tokens_observed, { prompt: 35, completion: 2 });
  assert.equal(tokens('prompt'), 0);
  assert.equal(tokens('completion'), 0);

  t.oh.failRead = true;
  clock += t.config.maxRunMs + MINUTE;
  await t.dispatcher.tick();
  assert.equal(tokens('prompt'), 5);
  assert.equal(tokens('completion'), 2);
  const reloaded = new JobStore(t.jobs.file);
  await reloaded.load();
  assert.deepEqual(reloaded.jobs.get(job.id).tokens, { prompt: 95, completion: 8 });
  assert.deepEqual(reloaded.jobs.get(job.id).tokens_seen, { prompt: 35, completion: 2 });
});

test('a continued run adds only the tokens that came after its continuation', async () => {
  const t = await setup(forgeSend, { RESUME_ATTEMPTS: '3' });
  const conversation = 'conv-c1';
  const original = addRunning(t, 'ai:changes', conversation);
  t.oh.usage[conversation] = { default: { token_usages: [{ prompt_tokens: 100, completion_tokens: 10 }] } };
  t.oh.states[conversation] = 'stuck';
  clock += MINUTE;
  await t.dispatcher.tick();
  assert.equal(original.resumes, 1, 'the stuck run is continued on its conversation');
  assert.equal(tokens('prompt'), 100, 'what the stuck run used is counted at its stop');
  assert.equal(tokens('completion'), 10);

  const reloaded = new JobStore(t.jobs.file);
  await reloaded.load();
  const job = reloaded.jobs.get(original.id);
  assert.ok(job);
  const dispatcher = createDispatcher(t.config, reloaded, t.send, { error() {} }, () => clock);

  const highWater = { prompt: 100, completion: 10 };
  const checkUnchanged = (reasoning) => {
    assert.equal(job.conversation_id, conversation);
    const expected = reasoning === undefined ? highWater : { ...highWater, reasoning };
    assert.deepEqual(job.tokens, expected);
    assert.deepEqual(job.tokens_observed, expected);
    assert.deepEqual(job.tokens_seen, expected);
    assert.equal(tokens('prompt'), 100);
    assert.equal(tokens('completion'), 10);
  };
  checkUnchanged();

  t.oh.usage[conversation] = { default: { token_usages: [{ reasoning_tokens: 2 }] } };
  await dispatcher.tick();
  const settled = new JobStore(t.jobs.file);
  await settled.load();
  assert.deepEqual(settled.jobs.get(job.id).tokens, { ...highWater, reasoning: 2 });
  assert.equal(tokens('reasoning'), 0, 'resume settling is not a count boundary');

  t.oh.usage[conversation] = { default: { token_usages: [{ prompt_tokens: 60 }] } };
  clock += 2 * MINUTE;
  await dispatcher.tick();
  assert.equal(job.resumes, 2, 'the lower partial observation was polled at a continuation');
  assert.equal(tokens('reasoning'), 2, 'the boundary retained the observation from resume settling');
  checkUnchanged(2);

  t.oh.usage[conversation] = { default: { token_usages: [{ prompt_tokens: 100, completion_tokens: 10 }] } };
  clock += 2 * MINUTE;
  await dispatcher.tick();
  assert.equal(job.resumes, 3, 'the old totals reappear at a continuation without adding tokens');
  checkUnchanged(2);

  t.oh.states[conversation] = 'finished';
  t.oh.usage[conversation] = {
    default: {
      token_usages: [
        { prompt_tokens: 100, completion_tokens: 10 },
        { prompt_tokens: 40, completion_tokens: 4 },
      ],
    },
  };
  clock += 2 * MINUTE;
  await dispatcher.tick();
  assert.equal(job.status, 'done');
  assert.equal(tokens('prompt') - highWater.prompt, 40);
  assert.equal(tokens('completion') - highWater.completion, 4);
  assert.deepEqual(job.tokens, { prompt: 140, completion: 14, reasoning: 2 });
  assert.deepEqual(job.tokens_seen, { prompt: 140, completion: 14, reasoning: 2 });
});

test('a new conversation after an error starts its own count; the first one is kept', async () => {
  const t = await setup();
  const conversation = 'conv-x1';
  const original = addRunning(t, 'ai:changes', conversation);
  const snapshot = { default: { token_usages: [{ prompt_tokens: 30, completion_tokens: 3, reasoning_tokens: 0 }] } };
  const first = { prompt: 30, completion: 3, reasoning: 0 };
  t.oh.usage[conversation] = snapshot;
  clock += MINUTE;
  await t.dispatcher.tick();
  assert.deepEqual(original.tokens, first);

  const reloaded = new JobStore(t.jobs.file);
  await reloaded.load();
  const job = reloaded.jobs.get(original.id);
  assert.deepEqual(job.tokens, first);
  assert.deepEqual(job.tokens_observed, first);
  assert.equal(job.tokens_seen, undefined);
  assert.equal(tokens('prompt'), 0);
  assert.equal(tokens('completion'), 0);

  const dispatcher = createDispatcher(t.config, reloaded, t.send, { error() {} }, () => clock);
  await dispatcher.tick(); // replay after restart
  assert.deepEqual(job.tokens, first);
  t.oh.usage[conversation] = { default: { token_usages: [{ prompt_tokens: 32 }] } };
  await dispatcher.tick();
  t.oh.failRead = true;
  await dispatcher.tick();
  assert.deepEqual(job.tokens, { ...first, prompt: 32 });
  assert.equal(tokens('prompt'), 0);
  assert.equal(tokens('completion'), 0);

  t.oh.failRead = false;
  t.oh.states[conversation] = 'error';
  await dispatcher.tick();
  assert.equal(job.status, 'queued', 'an error is run once more');
  assert.equal(tokens('prompt'), 32);
  assert.equal(tokens('completion'), 3, 'the boundary response omitted completion');
  assert.deepEqual(job.tokens_observed, { ...first, prompt: 32 });
  // The fake OpenHands numbers its conversations from 1: the new one is conv-1 (the old one was conv-x1, inserted by the test).
  t.oh.usage['conv-1'] = { default: { token_usages: [{ prompt_tokens: 20, completion_tokens: 2 }] } };
  clock += 2 * MINUTE;
  await dispatcher.tick();
  assert.equal(job.conversation_id, 'conv-1');
  assert.equal(job.tokens_seen, undefined);
  assert.equal(job.tokens_observed, undefined);
  assert.deepEqual(job.tokens, { ...first, prompt: 32 });
  t.oh.states['conv-1'] = 'finished';
  clock += MINUTE;
  await dispatcher.tick();
  assert.equal(job.status, 'done');
  assert.equal(tokens('prompt'), 52);
  assert.equal(tokens('completion'), 5);
  const finished = new JobStore(t.jobs.file);
  await finished.load();
  assert.deepEqual(finished.jobs.get(job.id).tokens, { ...first, prompt: 52, completion: 5 });
});

test('tokenUsage sums every usage id and LLM call, and is null without usage', () => {
  assert.equal(tokenUsage({ stats: { usage_to_metrics: {} } }), null);
  assert.equal(tokenUsage({ stats: {} }), null);
  assert.deepEqual(
    tokenUsage({
      metrics: {
        usage_to_metrics: {
          default: { token_usages: [call(1, 2, 3, 4, 5)] },
          condenser: { token_usages: [call(10, 20)] },
        },
      },
    }),
    { prompt: 11, completion: 22, cache_read: 3, cache_write: 5, reasoning: 4 },
  );
});

test('conversationCost distinguishes missing and empty metrics from explicit zero', () => {
  assert.equal(conversationCost({}), null);
  assert.equal(conversationCost({ stats: { usage_to_metrics: {} } }), null);
  assert.equal(conversationCost({ stats: { usage_to_metrics: { model: {} } } }), null);
  assert.equal(
    conversationCost({
      stats: { usage_to_metrics: { model: { accumulated_cost: 0, accumulated_token_usage: { prompt_tokens: 0 } } } },
    }),
    0,
  );
});
test('conversationCost omits a cost whose own entry has no tokens, even beside a token-bearing entry', () => {
  assert.equal(
    conversationCost({
      stats: {
        usage_to_metrics: {
          costOnly: { accumulated_cost: 5 },
          tokensOnly: { accumulated_token_usage: { prompt_tokens: 3 } },
        },
      },
    }),
    null,
  );
  assert.equal(
    conversationCost({
      stats: {
        usage_to_metrics: {
          tokensOnly: { token_usages: [{ prompt_tokens: 3 }] },
          costOnly: { accumulated_cost: 5, accumulated_token_usage: { prompt_tokens: -1 } },
        },
      },
    }),
    null,
  );
});
test('conversationCost returns null when every observed cost is invalid', () => {
  const tokens = { accumulated_token_usage: { prompt_tokens: 0 } };
  assert.equal(
    conversationCost({
      stats: {
        usage_to_metrics: {
          text: { ...tokens, accumulated_cost: '3' },
          negative: { ...tokens, accumulated_cost: -4 },
          nil: { ...tokens, accumulated_cost: null },
          nan: { ...tokens, accumulated_cost: NaN },
          infinity: { ...tokens, accumulated_cost: Infinity },
        },
      },
    }),
    null,
  );
});
test('conversationCost keeps the one eligible cost among malformed entries', () => {
  assert.equal(
    conversationCost({
      stats: {
        usage_to_metrics: {
          valid: { accumulated_cost: 1.25, accumulated_token_usage: { prompt_tokens: 0 } },
          text: { accumulated_cost: '3', accumulated_token_usage: { prompt_tokens: 0 } },
          negative: { accumulated_cost: -4, accumulated_token_usage: { prompt_tokens: 0 } },
          nil: { accumulated_cost: null },
          nan: { accumulated_cost: NaN, accumulated_token_usage: { prompt_tokens: 0 } },
          infinity: { accumulated_cost: Infinity, accumulated_token_usage: { prompt_tokens: 0 } },
          costOnly: { accumulated_cost: 2 },
        },
      },
    }),
    1.25,
  );
});
test('conversationCost accepts legacy per-call tokens in stats and explicit zero cost and token', () => {
  assert.equal(
    conversationCost({
      stats: { usage_to_metrics: { old: { token_usages: [{ prompt_tokens: 4 }], accumulated_cost: 2 } } },
    }),
    2,
  );
  assert.equal(
    conversationCost({
      stats: { usage_to_metrics: { zero: { token_usages: [{ cache_write_tokens: 0 }], accumulated_cost: 0 } } },
    }),
    0,
  );
});
test('conversationCost omits an ambiguous cost when two entries qualify, even with unequal amounts', () => {
  assert.equal(
    conversationCost({
      stats: {
        usage_to_metrics: {
          a: { accumulated_cost: 1.25, accumulated_token_usage: { prompt_tokens: 0 } },
          b: { accumulated_cost: 2, token_usages: [{ prompt_tokens: 0 }] },
        },
      },
    }),
    null,
  );
});
test('tokenUsage keeps its legacy metrics fallback while conversationCost reads only stats', () => {
  const data = {
    metrics: { usage_to_metrics: { old: { token_usages: [{ prompt_tokens: 4 }], accumulated_cost: 2 } } },
  };
  assert.deepEqual(tokenUsage(data), { prompt: 4 });
  assert.equal(conversationCost(data), null);
});
test('parseAttemptUsage preserves a same-entry cost and omits an unpaired or ambiguous one without losing tokens', () => {
  const zero = {
    prompt_tokens: 0,
    completion_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: 0,
  };
  const tokens = { prompt: 0, completion: 0, cache_read: 0, cache_write: 0, reasoning: 0 };
  const base = {
    requestedModel: null,
    actualModel: null,
    actualProvider: null,
    tokens,
    costAmount: null,
    costCurrency: null,
  };
  const stats = (usage_to_metrics) => ({ stats: { usage_to_metrics } });
  assert.deepEqual(parseAttemptUsage(stats({ model: { accumulated_token_usage: zero, accumulated_cost: 1.5 } })), {
    ...base,
    costAmount: 1.5,
  });
  assert.deepEqual(
    parseAttemptUsage(stats({ costOnly: { accumulated_cost: 3 }, tokens: { accumulated_token_usage: zero } })),
    base,
  );
  assert.deepEqual(
    parseAttemptUsage(
      stats({
        a: { accumulated_token_usage: zero, accumulated_cost: 1.5 },
        b: { accumulated_token_usage: zero, accumulated_cost: 2.5 },
      }),
    ),
    base,
  );
});
test('/status.json adds the tokens of the last 7 days per repository and tier, and leaves older runs out', async () => {
  const t = await setup();
  const eventOf = (label, number) => ({ ...event(label, number), label });
  t.jobs.add({
    key: repo + '#57:ai:ready',
    label: 'ai:ready',
    event: eventOf('ai:ready', 57),
    status: 'done',
    created: clock - 2 * DAY,
    started: clock - 2 * DAY,
    finished: clock - 2 * DAY + MINUTE,
    tokens: { prompt: 100, completion: 10, cache_read: 5, cache_write: 1, reasoning: 2 },
    attempts: 0,
  });
  t.jobs.add({
    key: repo + '#58:ai:ready',
    label: 'ai:ready',
    event: eventOf('ai:ready', 58),
    status: 'done',
    created: clock - 3 * DAY,
    started: clock - 3 * DAY,
    finished: clock - 3 * DAY + MINUTE,
    tokens: { prompt: 50, completion: 5 },
    attempts: 0,
  });
  t.jobs.add({
    key: repo + '#61:ai:ready',
    label: 'ai:ready',
    event: eventOf('ai:ready', 61),
    status: 'done',
    created: clock - DAY,
    started: clock - DAY,
    finished: clock - DAY + MINUTE,
    attempts: 0,
  });
  t.jobs.add({
    key: repo + '#59:ai:ready',
    label: 'ai:ready',
    event: eventOf('ai:ready', 59),
    status: 'done',
    created: clock - 10 * DAY,
    started: clock - 10 * DAY,
    finished: clock - 10 * DAY + MINUTE,
    tokens: { prompt: 9999, completion: 9999, cache_read: 9999, cache_write: 0, reasoning: 0 },
    attempts: 0,
  });
  t.jobs.add({
    key: repo + '#60:ai:cheap',
    label: 'ai:cheap',
    event: eventOf('ai:cheap', 60),
    status: 'done',
    created: clock - DAY,
    started: clock - DAY,
    finished: clock - DAY + MINUTE,
    tokens: { prompt: 7, completion: 1, cache_read: 2, cache_write: 0, reasoning: 0 },
    attempts: 0,
  });
  const status = buildStatus({ config: t.config, jobs: t.jobs, now: clock });
  const tiers = status.summary[repo].tiers;
  assert.deepEqual(tiers.free.tokens, { prompt: 150, completion: 15, cache_read: 5 });
  assert.deepEqual(tiers.cheap.tokens, { prompt: 7, completion: 1, cache_read: 2 });
  assert.deepEqual(status.issues.find((issue) => issue.issue === repo + '#58').runs[0].tokens, {
    prompt: 50,
    completion: 5,
  });
  assert.equal(status.issues.find((issue) => issue.issue === repo + '#61').runs[0].tokens, undefined);
  assert.deepEqual(
    [...t.jobs.jobs.values()].find((job) => job.key === repo + '#58:ai:ready').tokens,
    { prompt: 50, completion: 5 },
    'projection does not densify stored source',
  );
  const usage = issueUsage([
    { kind: 'worker', tokens: { prompt: 12 }, cost: null },
    { kind: 'worker', tokens: null, cost: null },
  ]);
  assert.deepEqual(usage.tokens, { prompt: 12, completion: 0, cache_read: 0, cache_write: 0, reasoning: 0 });
  assert.equal(usage.runs, 2);
  assert.equal(usage.reported, 1);
  const zeroUsage = issueUsage([
    { kind: 'worker', tokens: { prompt: 0 }, cost: null },
    { kind: 'worker', tokens: null, cost: null },
  ]);
  assert.deepEqual(zeroUsage.tokens, { prompt: 0, completion: 0, cache_read: 0, cache_write: 0, reasoning: 0 });
  assert.equal(zeroUsage.reported, 1);
  assert.equal(tiers.free.last_30_days.started, 4, 'the runs of 30 days are still counted in the window');
});

async function pollCost(t, job, observed, total, seen = undefined) {
  t.oh.usage[job.conversation_id] =
    observed === undefined
      ? {}
      : { model: { accumulated_cost: observed, accumulated_token_usage: { prompt_tokens: 0 } } };
  await t.dispatcher.tick();
  const reloaded = new JobStore(t.jobs.file);
  await reloaded.load();
  const stored = reloaded.jobs.get(job.id);
  assert.ok(stored);
  assert.equal(Object.hasOwn(stored, 'cost'), total !== undefined);
  assert.equal(stored.cost, total);
  assert.equal(Object.hasOwn(stored, 'cost_seen'), seen !== undefined);
  assert.equal(stored.cost_seen, seen);
  return stored;
}

test('errored retry conversation cost is cleared only when the replacement conversation starts', async () => {
  const t = await setup();
  const job = addRunning(t, 'ai:changes', 'conv-cost-retry');
  t.oh.usage['conv-cost-retry'] = {
    model: { accumulated_cost: 4, accumulated_token_usage: { prompt_tokens: 0 } },
  };
  t.oh.states['conv-cost-retry'] = 'error';
  await t.dispatcher.tick();
  assert.equal(job.status, 'queued');
  assert.equal(job.cost, 4);
  assert.equal(job.cost_seen, undefined);
  let store = new JobStore(t.jobs.file);
  await store.load();
  let persisted = store.jobs.get(job.id)!;
  assert.equal(persisted.cost, 4);
  assert.equal(persisted.cost_seen, undefined);

  clock = job.next_try + 1;
  t.oh.failStart = true;
  await t.dispatcher.tick();
  assert.equal(job.status, 'queued');
  assert.equal(job.cost, 4, 'a failed start keeps the old cost until a replacement starts');
  assert.equal(job.cost_seen, undefined);
  store = new JobStore(t.jobs.file);
  await store.load();
  persisted = store.jobs.get(job.id)!;
  assert.equal(persisted.cost, 4);
  assert.equal(persisted.cost_seen, undefined);

  t.oh.failStart = false;
  clock = job.next_try + 1;
  await t.dispatcher.tick();
  assert.equal(job.status, 'running');
  assert.notEqual(job.conversation_id, 'conv-cost-retry');
  assert.equal(Object.hasOwn(job, 'cost'), false);
  assert.equal(Object.hasOwn(job, 'cost_seen'), false);
  store = new JobStore(t.jobs.file);
  await store.load();
  persisted = store.jobs.get(job.id)!;
  assert.equal(Object.hasOwn(persisted, 'cost'), false);
  assert.equal(Object.hasOwn(persisted, 'cost_seen'), false);

  await pollCost(t, job, 1, 1);
  await pollCost(t, job, 1, 1);
  await pollCost(t, job, 2, 2);
});

test('running polls replace reported cost exactly, persisting lower amounts and zero across reloads', async () => {
  const t = await setup();
  const job = addRunning(t, 'ai:changes', 'conv-cost');
  await t.jobs.persist(clock);
  await pollCost(t, job, undefined, undefined);
  await pollCost(t, job, 0, 0);
  await pollCost(t, job, 1.25, 1.25);
  await pollCost(t, job, 1.25, 1.25);
  await pollCost(t, job, undefined, 1.25);
  await pollCost(t, job, 1, 1);
  await pollCost(t, job, 0, 0);
  await pollCost(t, job, 2, 2);
});

test('running polls ignore invalid-only costs and persist the one valid cost across reloads', async () => {
  const t = await setup();
  const job = addRunning(t, 'ai:changes', 'conv-invalid-mixed-cost');
  await t.jobs.persist(clock);
  t.oh.usage[job.conversation_id] = {
    first: { accumulated_cost: '9', accumulated_token_usage: { prompt_tokens: 0 } },
    second: { accumulated_cost: -1, accumulated_token_usage: { prompt_tokens: 0 } },
    third: { accumulated_cost: null, accumulated_token_usage: { prompt_tokens: 0 } },
  };
  await t.dispatcher.tick();
  let reloaded = new JobStore(t.jobs.file);
  await reloaded.load();
  let stored = reloaded.jobs.get(job.id);
  assert.ok(stored);
  assert.equal(Object.hasOwn(stored, 'cost'), false);
  assert.equal(Object.hasOwn(stored, 'cost_seen'), false);

  t.oh.usage[job.conversation_id] = {
    first: { accumulated_cost: 3.75, accumulated_token_usage: { prompt_tokens: 0 } },
    second: { accumulated_cost: '9', accumulated_token_usage: { prompt_tokens: 0 } },
    third: { accumulated_cost: 2.5 },
  };
  await t.dispatcher.tick();
  reloaded = new JobStore(t.jobs.file);
  await reloaded.load();
  stored = reloaded.jobs.get(job.id);
  assert.ok(stored);
  assert.equal(stored.cost, 3.75);
  assert.equal(Object.hasOwn(stored, 'cost_seen'), false);
});

test('missing and ambiguous cost readings leave stored cost and checkpoint untouched', async () => {
  const t = await setup();
  const id = 'conv-unobserved';
  const job = addRunning(t, 'ai:changes', id, { cost: 4, cost_seen: 2 });
  await t.jobs.persist(clock);

  await pollCost(t, job, undefined, 4, 2);
  assert.equal(job.cost, 4);
  assert.equal(job.cost_seen, 2);

  t.oh.usage[id] = {
    first: { accumulated_cost: 1.25, accumulated_token_usage: { prompt_tokens: 0 } },
    second: { accumulated_cost: 2, token_usages: [{ prompt_tokens: 0 }] },
  };
  await t.dispatcher.tick();
  assert.equal(job.cost, 4, 'an ambiguous reading leaves stored cost untouched');
  assert.equal(job.cost_seen, 2);
  const reloaded = new JobStore(t.jobs.file);
  await reloaded.load();
  const stored = reloaded.jobs.get(job.id);
  assert.ok(stored);
  assert.equal(stored.cost, 4);
  assert.equal(stored.cost_seen, 2);

  await pollCost(t, job, 3, 3);
});

test('legacy stored cost and optional checkpoint are replaced rather than added to', async () => {
  const cases = [
    { stored: { cost: 0 }, observed: 2, expected: 2 },
    { stored: { cost: 0, cost_seen: 0 }, observed: 0, expected: 0 },
    { stored: { cost: 4 }, observed: 2, expected: 2 },
    { stored: { cost: 4, cost_seen: 2 }, observed: 3, expected: 3 },
    { stored: { cost: 4, cost_seen: 4 }, observed: 4, expected: 4 },
  ];
  for (const { stored, observed, expected } of cases) {
    const t = await setup();
    const job = addRunning(t, 'ai:changes', 'conv-legacy', stored);
    await t.jobs.persist(clock);
    await pollCost(t, job, observed, expected);
    await pollCost(t, job, observed, expected);
  }
});

test('same-conversation resume keeps cost on a missing read and replaces it on eligible reads', async () => {
  const t = await setup();
  const id = 'conv-resume';
  const job = addRunning(t, 'ai:changes', id, { cost: 8, cost_seen: 2 });
  t.oh.states[id] = 'stuck';
  const missing = await pollCost(t, job, undefined, 8, 2);
  assert.equal(missing.resumed_from, 'stuck');
  assert.equal(missing.conversation_id, id);
  const resumed = await pollCost(t, job, 3, 3);
  assert.equal(resumed.resumed_from, 'stuck');
  assert.equal(resumed.conversation_id, id);
  const settling = await pollCost(t, job, 4, 4);
  assert.equal(settling.status, 'running');
  assert.equal(settling.resumed_at, resumed.resumed_at);
});

test('reported cost does not defer timeout handling on an overdue running poll', async () => {
  const t = await setup();
  const job = addRunning(t, 'ai:changes', 'conv-overdue');
  clock += t.config.maxRunMs + 1;
  const stored = await pollCost(t, job, 1, 1);
  assert.equal(stored.resumed_from, 'timeout');
});

test('a failed pause-stop check still persists replaced observed cost', async () => {
  let checks = 0;
  const t = await setup((url, request) => {
    if (request.method === 'GET' && new URL(url).pathname.endsWith('/pulls/34')) {
      checks++;
      return { ok: false, status: 500, text: async () => 'unavailable' };
    }
    return forgeSend(url, request);
  });
  const id = 'conv-paused';
  const job = addRunning(t, 'ai:changes', id, { cost: 8, cost_seen: 0 });
  t.oh.states[id] = 'paused';
  const stored = await pollCost(t, job, 1, 1);
  assert.equal(checks, 1);
  assert.equal(stored.status, 'running');
  assert.equal(stored.resumed_at, undefined);
});

test('tokenUsage reads accumulated_token_usage when the per-call list is empty (agent-canvas)', () => {
  const data = {
    stats: {
      usage_to_metrics: {
        default: {
          accumulated_token_usage: {
            prompt_tokens: 1335363,
            completion_tokens: 4805,
            cache_read_tokens: 1234688,
            cache_write_tokens: 0,
            reasoning_tokens: 150,
          },
          token_usages: [],
        },
        condenser: {
          accumulated_token_usage: {
            prompt_tokens: 0,
            completion_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
          },
          token_usages: [],
        },
      },
    },
  };
  assert.deepEqual(tokenUsage(data), {
    prompt: 1335363,
    completion: 4805,
    cache_read: 1234688,
    cache_write: 0,
    reasoning: 150,
  });
});

test('tokenUsage does not count a call twice when both totals and the per-call list are there', () => {
  const data = {
    stats: {
      usage_to_metrics: {
        default: {
          accumulated_token_usage: { prompt_tokens: 30, completion_tokens: 3 },
          token_usages: [
            { prompt_tokens: 10, completion_tokens: 1 },
            { prompt_tokens: 20, completion_tokens: 2 },
          ],
        },
      },
    },
  };
  assert.equal(tokenUsage(data)?.prompt, 30);
});

test('tokenUsage without any reported usage is null, not zero', () => {
  assert.equal(tokenUsage({ stats: { usage_to_metrics: { default: { token_usages: [] } } } }), null);
});
test('tokenUsage keeps only observed keys and sums them across calls and entries', () => {
  const data = {
    stats: {
      usage_to_metrics: {
        a: { token_usages: [{ prompt_tokens: 5 }, { prompt_tokens: 7, reasoning_tokens: 2 }] },
        b: { token_usages: [{ completion_tokens: 3 }] },
      },
    },
  };
  assert.deepEqual(tokenUsage(data), { prompt: 12, reasoning: 2, completion: 3 });
});
test('tokenUsage keeps an explicit cache-write zero as an own key', () => {
  const totals = tokenUsage({ stats: { usage_to_metrics: { a: { token_usages: [{ cache_write_tokens: 0 }] } } } });
  assert.deepEqual(totals, { cache_write: 0 });
  assert(Object.hasOwn(totals, 'cache_write'));
  assert.equal(Object.hasOwn(totals, 'cache_read'), false);
});
test('tokenUsage ignores nulls, strings, negatives, NaN and Infinity, and is null without valid values', () => {
  const invalid = {
    prompt_tokens: '5',
    completion_tokens: -1,
    cache_read_tokens: NaN,
    cache_write_tokens: Infinity,
    reasoning_tokens: null,
  };
  assert.equal(tokenUsage({ stats: { usage_to_metrics: { a: { token_usages: [invalid] } } } }), null);
  assert.equal(
    tokenUsage({ stats: { usage_to_metrics: { a: { accumulated_token_usage: invalid, token_usages: [] } } } }),
    null,
  );
  assert.deepEqual(
    tokenUsage({ stats: { usage_to_metrics: { a: { token_usages: [invalid, { prompt_tokens: 4 }] } } } }),
    { prompt: 4 },
  );
});
test('tokenUsage is null for empty entries, empty calls and no observation', () => {
  const empty = { accumulated_token_usage: {}, token_usages: [] };
  assert.equal(tokenUsage({ stats: { usage_to_metrics: { a: empty } } }), null);
  assert.equal(
    tokenUsage({
      stats: { usage_to_metrics: { a: {}, b: { token_usages: [{}] }, c: { accumulated_token_usage: {} } } },
    }),
    null,
  );
  assert.equal(tokenUsage({}), null);
});
test('tokenUsage prefers accumulated_token_usage per entry and falls back to the per-call list of older versions', () => {
  const data = {
    stats: {
      usage_to_metrics: {
        new: {
          accumulated_token_usage: { prompt_tokens: 30 },
          token_usages: [{ prompt_tokens: 10, completion_tokens: 9 }],
        },
        old: { token_usages: [{ prompt_tokens: 1 }, { completion_tokens: 4 }] },
      },
    },
  };
  assert.deepEqual(tokenUsage(data), { prompt: 31, completion: 4 });
});
test('the count boundary checkpoints only observed keys against legacy high-water marks', async () => {
  const t = await setup();
  const job = addRunning(t, 'ai:changes', 'conv-sparse', {
    tokens: { prompt: 100, completion: 0, reasoning: 8 },
    tokens_seen: { prompt: 40, cache_write: 3 },
  });
  t.oh.usage['conv-sparse'] = { default: { token_usages: [{ prompt_tokens: 60, reasoning_tokens: 0 }] } };
  t.oh.states['conv-sparse'] = 'finished';
  clock += 5 * MINUTE;
  await t.dispatcher.tick();
  assert.equal(job.status, 'done');
  assert.deepEqual(job.tokens, { prompt: 120, completion: 0, reasoning: 8 });
  assert.deepEqual(job.tokens_seen, { prompt: 60, cache_write: 3, reasoning: 0 });
  assert.equal(tokens('prompt'), 20);
  assert.equal(tokens('completion'), 0);
  assert.equal(tokens('reasoning'), 0);
  assert.deepEqual(job.tokens_observed, { prompt: 60, cache_write: 3, reasoning: 0 });
});
test('a live observation stores an explicit zero but no missing fields', async () => {
  const t = await setup();
  const job = addRunning(t, 'ai:changes', 'conv-zero');
  t.oh.usage['conv-zero'] = { default: { token_usages: [{ cache_write_tokens: 0 }] } };
  await t.dispatcher.tick();
  assert.deepEqual(job.tokens, { cache_write: 0 });
  assert.deepEqual(job.tokens_observed, { cache_write: 0 });
  assert.equal(job.tokens_seen, undefined);
});
test('tokenUsage falls back to metrics.usage_to_metrics, and stats wins when both exist', () => {
  assert.deepEqual(tokenUsage({ metrics: { usage_to_metrics: { a: { token_usages: [{ prompt_tokens: 4 }] } } } }), {
    prompt: 4,
  });
  assert.deepEqual(
    tokenUsage({
      metrics: { usage_to_metrics: { a: { token_usages: [{ prompt_tokens: 4 }] } } },
      stats: { usage_to_metrics: { b: { token_usages: [{ prompt_tokens: 9 }] } } },
    }),
    { prompt: 9 },
  );
});

test('tokenUsage prefers accumulated_token_usage with sparse data', () => {
  assert.deepEqual(
    tokenUsage({
      stats: {
        usage_to_metrics: {
          a: {
            accumulated_token_usage: { prompt_tokens: 30 },
            token_usages: [{ prompt_tokens: 10 }, { completion_tokens: 1 }],
          },
        },
      },
    }),
    { prompt: 30 },
  );
});

test('a partial observation persists only observed keys', async () => {
  const t = await setup();
  const job = addRunning(t, 'ai:changes', 'conv-p1');
  t.oh.usage['conv-p1'] = { default: { token_usages: [{ prompt_tokens: 10 }] } };
  t.oh.states['conv-p1'] = 'finished';
  clock += 5 * MINUTE;
  await t.dispatcher.tick();
  assert.equal(job.status, 'done');
  assert.deepEqual(job.tokens, { prompt: 10 });
  assert.deepEqual(job.tokens_seen, { prompt: 10 });
  assert.equal(tokens('prompt'), 10);
  assert.equal(tokens('completion'), 0);
});

test('unobserved stored values are preserved', async () => {
  const t = await setup();
  const job = addRunning(t, 'ai:changes', 'conv-p2', {
    tokens: { completion: 4, cache_write: 0 },
    tokens_seen: { completion: 4 },
  });
  t.oh.usage['conv-p2'] = { default: { token_usages: [{ prompt_tokens: 6 }] } };
  t.oh.states['conv-p2'] = 'finished';
  clock += 5 * MINUTE;
  await t.dispatcher.tick();
  assert.deepEqual(job.tokens, { completion: 4, cache_write: 0, prompt: 6 });
  assert.deepEqual(job.tokens_seen, { completion: 4, prompt: 6 });
});

test('invalid-only observations store no token keys', async () => {
  const t = await setup();
  const job = addRunning(t, 'ai:changes', 'conv-p3');
  t.oh.usage['conv-p3'] = { default: { token_usages: [{ prompt_tokens: -1, reasoning_tokens: null }] } };
  t.oh.states['conv-p3'] = 'finished';
  clock += 5 * MINUTE;
  await t.dispatcher.tick();
  assert.equal(job.status, 'done');
  assert.equal(Object.hasOwn(job, 'tokens'), false);
  assert.equal(Object.hasOwn(job, 'tokens_seen'), false);
});

test('token-only totals and an explicit cache-write zero survive a ledger reload', async () => {
  const t = await setup();
  const conversation = 'conv-token-reload';
  const job = addRunning(t, 'ai:changes', conversation);
  t.oh.usage[conversation] = { default: { token_usages: [{ prompt_tokens: 17, cache_write_tokens: 0 }] } };
  clock += MINUTE;
  await t.dispatcher.tick();
  assert.equal(job.status, 'running');
  assert.deepEqual(job.tokens, { prompt: 17, cache_write: 0 });
  assert.equal(Object.hasOwn(job, 'tokens_seen'), false);
  assert.equal(tokens('prompt'), 0);

  t.oh.states[conversation] = 'finished';
  await t.dispatcher.tick();
  const reloaded = new JobStore(t.jobs.file);
  await reloaded.load();
  const stored = reloaded.jobs.get(job.id);
  assert.ok(stored);
  assert.equal(stored.status, 'done');
  assert.deepEqual(stored.tokens, { prompt: 17, cache_write: 0 });
  assert.deepEqual(stored.tokens_seen, { prompt: 17, cache_write: 0 });
  assert.equal(Object.hasOwn(stored, 'cost'), false);
  assert.equal(Object.hasOwn(stored, 'cost_seen'), false);
  assert.equal(tokens('prompt'), 17);
  assert.doesNotMatch(metrics.render(), /^forgehands_tokens_total\{.*type="cache_write".*\}/m);
});

test('legacy jobs without usage keys retain their omissions after a load and save', async () => {
  const file = join(dir, 'legacy-jobs.json');
  const keys = ['tokens', 'tokens_observed', 'tokens_seen', 'cost', 'cost_seen'];
  const legacyJob = { id: 'legacy', key: repo + '#26:ai:changes', label: 'ai:changes', status: 'done', created: clock };
  await writeFile(file, JSON.stringify({ version: 2, jobs: [legacyJob] }));

  const store = new JobStore(file);
  await store.load();
  const loaded = store.jobs.get(legacyJob.id);
  assert.ok(loaded);
  for (const key of keys) assert.equal(Object.hasOwn(loaded, key), false, key);
  await store.persist(clock);

  const reopened = new JobStore(file);
  await reopened.load();
  const saved = reopened.jobs.get(legacyJob.id);
  assert.ok(saved);
  for (const key of keys) assert.equal(Object.hasOwn(saved, key), false, key);
});
