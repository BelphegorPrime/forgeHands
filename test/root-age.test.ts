// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The root request number of a job: the smallest issue number on its chain of `Part of #n` parents.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { parentOf, rootNumber, splitDepth } from '#src/agent/root-age.js';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import { buildQueue, ctx, env, event, fakeApi, quiet, startOrder } from './helpers/direct.ts';

const forgeOf = (bodies, reads = [], closed = []) => ({
  getIssue: async (repository, number) => {
    reads.push(repository + '#' + number);
    if (!(number in bodies)) throw new Error('HTTP 404');
    return { number, state: closed.includes(number) ? 'closed' : 'open', body: bodies[number] };
  },
});

test('parentOf finds the Part of line', () => {
  assert.equal(parentOf('Part of #199\n\n## Goal'), 199);
  assert.equal(parentOf('Intro\n  part of #7 and more'), 7);
});

test('parentOf ignores text without it', () => {
  assert.equal(parentOf(undefined), null);
  assert.equal(parentOf('See Part of #4 in the text'), null);
  assert.equal(parentOf('Part of #0'), null);
  assert.equal(parentOf('Part of #99999999999999999999'), null);
  assert.equal(parentOf('Part of #x'), null);
});

test('rootNumber follows the chain up to depth 5 and stops', async () => {
  const reads = [];
  const bodies = {
    6: 'Part of #5',
    5: 'Part of #4',
    4: 'Part of #3',
    3: 'Part of #2',
    2: 'Part of #1',
    1: 'Part of #0',
  };
  assert.equal(await rootNumber(forgeOf(bodies, reads), 'o/a', 7, 'Part of #6', quiet), 2);
  assert.equal(reads.length, 5);
});

test('rootNumber stops on a cycle', async () => {
  const reads = [];
  assert.equal(
    await rootNumber(forgeOf({ 3: 'Part of #9', 9: 'Part of #3' }, reads), 'o/a', 9, 'Part of #3', quiet),
    3,
  );
  assert.equal(reads.length, 1);
});

test('rootNumber keeps what it found when a read fails', async () => {
  const logged = [];
  const root = await rootNumber(forgeOf({ 8: 'Part of #2' }), 'o/a', 10, 'Part of #8', {
    error: (...args) => logged.push(args.join(' ')),
  });
  assert.equal(root, 2);
  const failed = await rootNumber(forgeOf({}), 'o/a', 10, 'Part of #8', {
    error: (...args) => logged.push(args.join(' ')),
  });
  assert.equal(failed, 8);
  assert.equal(logged.length, 2);
});

test('splitDepth counts closed and other durable markers across ordinary parents before legacy comments', async () => {
  const reads = [];
  const comments = [];
  const bodies = {
    10: 'Part of #9',
    9: 'Part of #8',
    8: 'Part of #7',
    7: 'Part of #6',
    6: 'Part of #5',
    5: 'Part of #4',
    4: 'root',
  };
  const forge = {
    ...forgeOf(bodies, reads, [5]),
    agentLogin: async () => 'Bot',
    listComments: async (repo, n, limit, on, page) => {
      comments.push([repo, n, page]);
      return [];
    },
  };
  const jobs = { hasExhaustionSplit: (_repo, n) => n === 5 || n === 4 };
  assert.equal(await splitDepth(forge, jobs, 'o/a', 11, 'Part of #10', 2, quiet), 2);
  assert.deepEqual(reads, ['o/a#10', 'o/a#9', 'o/a#8', 'o/a#7', 'o/a#6', 'o/a#5']);
  assert.equal(comments.length, 5);
});

test('splitDepth counts only authenticated exact legacy first lines and keeps walking on comment errors', async () => {
  const bodies = { 8: 'Part of #7', 7: 'root' };
  const forge = {
    ...forgeOf(bodies),
    agentLogin: async () => 'BoT',
    listComments: async (_r, n, _l, _o, page) => {
      if (n === 8) {
        if (page === 1) return [{ body: 'ordinary', user: { login: 'bot' } }];
        throw Error('comments unavailable');
      }
      if (page === 1)
        return [
          {
            body: 'ForgeHands: the run for worker ended with "stuck", so the ticket is probably too big for one run. It goes to the planner (planner) to be split into slices.',
            user: { login: 'bOt' },
          },
        ];
      return [];
    },
  };
  assert.equal(await splitDepth(forge, { hasExhaustionSplit: () => false }, 'o/a', 10, 'Part of #8', 1, quiet), 1);
});

test('splitDepth rejects cycle/self, malformed, missing and other-repository parents without extra reads', async () => {
  const noComments = { agentLogin: async () => 'bot', listComments: async () => [] };
  const reads = [];
  for (const [body, bodies] of [
    ['root', {}],
    ['Part of #x', {}],
    ['Part of #0', {}],
    ['Part of #10', {}],
  ])
    assert.equal(
      await splitDepth(
        { ...forgeOf(bodies, reads), ...noComments },
        { hasExhaustionSplit: () => false },
        'o/a',
        10,
        body,
        3,
        quiet,
      ),
      0,
    );
  assert.deepEqual(reads, []);
  assert.equal(
    await splitDepth(
      { ...forgeOf({ 3: 'Part of #9', 9: 'Part of #3' }), ...noComments },
      { hasExhaustionSplit: () => false },
      'o/a',
      9,
      'Part of #3',
      3,
      quiet,
    ),
    0,
  );
  const cross = [];
  assert.equal(
    await splitDepth(
      { ...forgeOf({ 5: 'Part of other/repo#1' }, cross), ...noComments },
      { hasExhaustionSplit: () => false },
      'o/a',
      20,
      'Part of #5',
      3,
      quiet,
    ),
    0,
  );
  assert.deepEqual(cross, ['o/a#5']);
});

test('splitDepth respects the 100-parent bound', async () => {
  const bodies = {};
  for (let n = 1000; n >= 900; n--) bodies[n] = 'Part of #' + (n - 1);
  const reads = [];
  const depth = await splitDepth(
    { ...forgeOf(bodies, reads), agentLogin: async () => null, listComments: async () => [] },
    { hasExhaustionSplit: () => false },
    'o/a',
    2000,
    'Part of #1000',
    500,
    quiet,
  );
  assert.equal(depth, 0);
  assert.equal(reads.length, 100);
});

test('splitDepth finds a legacy match on page 2 and rejects quoted, later-line, wrong-author, non-exhaustion, handback and pre-flight text', async () => {
  const template = (state = 'timeout') =>
    `ForgeHands: the run for ai:ready ended with "${state}", so the ticket is probably too big for one run. It goes to the planner (ai:planner) to be split into slices.`;
  const run = async (comments) =>
    await splitDepth(
      {
        ...forgeOf({ 8: 'root' }),
        agentLogin: async () => 'bot',
        listComments: async (_r, _n, _l, _o, page) => (page === 1 ? comments[0] : (comments[1] ?? [])),
      },
      { hasExhaustionSplit: () => false },
      'o/a',
      10,
      'Part of #8',
      1,
      quiet,
    );
  assert.equal(
    await run([[{ body: 'ordinary', user: { login: 'bot' } }], [{ body: template(), user: { login: 'BOT' } }]]),
    1,
  );
  for (const comment of [
    { body: template(), user: { login: 'someone' } },
    { body: '> ' + template(), user: { login: 'bot' } },
    { body: 'ordinary\n' + template(), user: { login: 'bot' } },
    { body: template('error'), user: { login: 'bot' } },
    {
      body: 'ForgeHands: the run for ai:ready ended with "max_iterations". A human has to look at it.',
      user: { login: 'bot' },
    },
    {
      body: 'ForgeHands: the run for ai:changes ended with "stuck" and goes back to the worker.',
      user: { login: 'bot' },
    },
    {
      body:
        'ForgeHands: the ticket breaks the pre-flight, so no worker starts on it:\n' +
        '- rule 1: missing acceptance criteria\n' +
        'It goes back to the planner (ai:planner) to be written again. This comment is written once per revision of the ticket.',
      user: { login: 'bot' },
    },
    { body: template().replace('ai:ready', ''), user: { login: 'bot' } },
    { body: template().replace('ai:planner', ''), user: { login: 'bot' } },
  ])
    assert.equal(await run([[comment], []]), 0);
});

test('splitDepth stops repeated pages, tolerates missing identity, and keeps confirmed depth when an issue read fails', async () => {
  const template =
    'ForgeHands: the run for ai:ready ended with "timeout", so the ticket is probably too big for one run. It goes to the planner (ai:planner) to be split into slices.';
  let pages = 0;
  const repeated = {
    ...forgeOf({ 8: 'root' }),
    agentLogin: async () => 'bot',
    listComments: async () => {
      pages++;
      return [{ body: 'same', user: { login: 'bot' } }];
    },
  };
  assert.equal(await splitDepth(repeated, { hasExhaustionSplit: () => false }, 'o/a', 10, 'Part of #8', 1, quiet), 0);
  assert.equal(pages, 2);
  assert.equal(
    await splitDepth(
      {
        ...forgeOf({ 8: 'root' }),
        listComments: async () => {
          throw Error('must not read');
        },
      },
      { hasExhaustionSplit: () => false },
      'o/a',
      10,
      'Part of #8',
      1,
      quiet,
    ),
    0,
  );
  assert.equal(
    await splitDepth(
      {
        ...forgeOf({ 8: 'root' }),
        agentLogin: async () => {
          throw Error('identity');
        },
        listComments: async () => [{ body: template, user: { login: 'bot' } }],
      },
      { hasExhaustionSplit: () => false },
      'o/a',
      10,
      'Part of #8',
      2,
      { error: () => {} },
    ),
    0,
  );
  assert.equal(
    await splitDepth(
      {
        ...forgeOf({}),
        agentLogin: async () => 'bot',
        listComments: async () => [{ body: template, user: { login: 'bot' } }],
      },
      { hasExhaustionSplit: (_r, n) => n === 8 },
      'o/a',
      10,
      'Part of #8',
      2,
      { error: () => {} },
    ),
    1,
  );
});

test('rootNumber only reads the same repository', async () => {
  const reads = [];
  await rootNumber(forgeOf({ 5: 'B' }, reads), 'o/a', 20, 'Part of #5\nPart of other/repo#1', quiet);
  assert.deepEqual(reads, ['o/a#5']);
});

test('sub-issues of an old epic start before a newer standalone ticket', async () => {
  const { jobs, dispatcher } = await buildQueue({ ALLOWED_REPOS: 'o/a' }, [
    ['o/a', 15],
    ['o/a', 20],
    ['o/a', 21],
  ]);
  for (const job of jobs.list('queued')) if (job.event.issue.number !== 15) job.root = 5;
  assert.deepEqual(await startOrder(dispatcher, jobs, 3), ['o/a#20', 'o/a#21', 'o/a#15']);
});

test('a ticket that is part of another is queued with the root of its chain', async () => {
  const config = loadConfig(env({}));
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const api = fakeApi();
  const asked = [];
  const send = async (url, request) => {
    if (!String(url).startsWith('https://forge.example/')) return api(url, request);
    const path = new URL(url).pathname;
    asked.push(path);
    if (path.endsWith('/issues/5'))
      return {
        ok: true,
        status: 200,
        json: async () => ({ number: 5, state: 'open', body: 'An epic without a parent' }),
      };
    return { ok: true, status: 200, json: async () => [] };
  };
  const dispatcher = createDispatcher(config, jobs, send, quiet, () => ctx.clock);
  const sub = event('ai:ready', 20);
  sub.issue.body = 'Part of #5\n\n## Goal';
  assert.equal((await dispatcher.enqueue(sub)).status, 'queued');
  assert.ok(
    asked.some((path) => path.endsWith('/issues/5')),
    'the parent was read',
  );
  assert.equal(jobs.list(true).find((job) => job.event.issue.number === 20).root, 5);
  assert.equal((await dispatcher.enqueue(event('ai:ready', 21))).status, 'queued');
  assert.equal(
    'root' in jobs.list(true).find((job) => job.event.issue.number === 21),
    false,
    'no parent: no root stored',
  );
});

test('splitDepth accepts planner labels containing parentheses', async () => {
  const comment =
    'ForgeHands: the run for ai:ready ended with "timeout", so the ticket is probably too big for one run. It goes to the planner (Planner (AI)) to be split into slices.';
  const forge = {
    ...forgeOf({ 8: 'root' }),
    agentLogin: async () => 'bot',
    listComments: async () => [{ body: comment, user: { login: 'bot' } }],
  };
  assert.equal(await splitDepth(forge, { hasExhaustionSplit: () => false }, 'o/a', 10, 'Part of #8', 1, quiet), 1);
});
