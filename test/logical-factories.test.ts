// @ts-nocheck -- the direct test helpers are deliberately loose (see factory-dispatch.test.ts).
// Logical factories (epic #1607, #1619): operator-owned repository groups with their own start budget, within the global limits.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '#src/config.js';
import { factoryIdOf, logicalFactoryUsage } from '#src/agent/logical-factories.js';
import { buildQueue } from '#src/agent/queue.js';
import { parseFactoryProfiles } from '#src/runtime/config/factory-profiles.js';
import { CheckRegistry } from '#src/runtime/extensions.js';
import { buildStatus } from '#src/server/status.js';
import { JobStore } from '#src/store/jobs.js';
import { ctx, createDispatcher, env, event, fakeApi, quiet, starts } from './helpers/direct.ts';

const HELLO = 'owner/hello';
const OTHER = 'owner/other';
const TWO_REPOS = { ALLOWED_REPOS: HELLO + ',' + OTHER, MAX_CONCURRENT: '4', MAX_CONCURRENT_PER_TIER: '5' };

// Both repositories use one profile; the logical factories only split the budgets.
const profiles = (logical, factories = [HELLO, OTHER]) =>
  parseFactoryProfiles(
    {
      profiles: [{ id: 'standard', version: 1 }],
      factories: factories.map((repository) => ({ repository, profile: 'standard' })),
      ...(logical ? { logical_factories: logical } : {}),
    },
    new CheckRegistry(),
  );

async function build(profilesOf, extra = {}) {
  const config = loadConfig(env({ ...TWO_REPOS, ...extra }), quiet, process.env, {
    ...(profilesOf ? { factoryProfiles: profilesOf } : {}),
  });
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  return { config, jobs, dispatcher: createDispatcher(config, jobs, fakeApi(), quiet, () => ctx.clock) };
}

const other = (label, number) => ({
  ...event(label, number),
  repository: { full_name: OTHER, clone_url: 'https://forge.example/owner/other.git', default_branch: 'main' },
});
const jobOf = (jobs, number, repository = HELLO) =>
  jobs.list().find((job) => job.event.issue.number === number && job.event.repository.full_name === repository);
const startedNumbers = () =>
  starts()
    .map((call) => call.body.tags.issue)
    .sort();
const reasonOf = (dispatcher, number) => {
  const view = buildQueue(dispatcher, HELLO, ctx.clock);
  return [...view.startable, ...view.waiting].find((entry) => entry.issue === number)?.reason;
};

test('two logical factories share one profile with separate budgets, and an exhausted one does not hold the other', async () => {
  const logical = [
    { id: 'alpha', repositories: [HELLO], max_starts_per_hour: 1 },
    { id: 'beta', repositories: [OTHER], max_starts_per_hour: 5 },
  ];
  const { jobs, dispatcher } = await build(profiles(logical));
  await dispatcher.enqueue(event('ai:ready', 1));
  await dispatcher.enqueue(event('ai:ready', 2));
  await dispatcher.enqueue(other('ai:ready', 3));
  await dispatcher.enqueue(other('ai:ready', 4));
  await dispatcher.tick();
  assert.deepEqual(startedNumbers(), ['1', '3', '4'], 'alpha starts once, beta keeps its own budget');
  assert.equal(jobOf(jobs, 1).logical_factory, 'alpha');
  assert.equal(jobOf(jobs, 3, OTHER).logical_factory, 'beta');
  assert.deepEqual(dispatcher.scheduler.holdOf(jobOf(jobs, 2), ctx.clock), {
    reason: 'hourly',
    scope: 'factory',
    factory: 'alpha',
  });
  assert.equal(reasonOf(dispatcher, 2), 'factory alpha starts per hour limit');
});

test('a logical factory at its concurrency limit holds only its own runs, and the global limit still caps every factory', async () => {
  const logical = [
    { id: 'alpha', repositories: [HELLO], max_concurrent: 1 },
    { id: 'beta', repositories: [OTHER] },
  ];
  const { jobs, dispatcher } = await build(profiles(logical), { MAX_CONCURRENT: '3' });
  await dispatcher.enqueue(event('ai:ready', 1));
  await dispatcher.enqueue(event('ai:ready', 2));
  await dispatcher.enqueue(other('ai:ready', 3));
  await dispatcher.enqueue(other('ai:ready', 4));
  await dispatcher.tick();
  assert.deepEqual(startedNumbers(), ['1', '3', '4'], 'the second alpha run waits, beta takes the free slot');
  assert.deepEqual(dispatcher.scheduler.holdOf(jobOf(jobs, 2), ctx.clock), {
    reason: 'concurrency',
    scope: 'global',
  });
  await dispatcher.enqueue(event('ai:ready', 5));
  await dispatcher.tick();
  assert.equal(starts().length, 3, 'the global limit of 3 holds the fifth run whatever its factory');
  assert.equal(reasonOf(dispatcher, 5), 'global limit');
});

test('the factory concurrency limit holds before the global limit is reached', async () => {
  const logical = [{ id: 'alpha', repositories: [HELLO], max_concurrent: 1 }];
  const { jobs, dispatcher } = await build(profiles(logical), { MAX_CONCURRENT: '3' });
  await dispatcher.enqueue(event('ai:ready', 1));
  await dispatcher.enqueue(event('ai:ready', 2));
  await dispatcher.tick();
  assert.deepEqual(startedNumbers(), ['1']);
  assert.deepEqual(dispatcher.scheduler.holdOf(jobOf(jobs, 2), ctx.clock), {
    reason: 'concurrency',
    scope: 'factory',
    factory: 'alpha',
  });
  assert.equal(reasonOf(dispatcher, 2), 'factory alpha concurrency limit');
});

test('the global starts per hour still hold a factory run that has budget of its own', async () => {
  const logical = [{ id: 'alpha', repositories: [HELLO], max_starts_per_hour: 2 }];
  const { jobs, dispatcher } = await build(profiles(logical), { MAX_RUNS_PER_HOUR: '2' });
  await dispatcher.enqueue(event('ai:ready', 1));
  await dispatcher.enqueue(other('ai:ready', 2));
  await dispatcher.enqueue(event('ai:ready', 3));
  await dispatcher.tick();
  assert.deepEqual(startedNumbers(), ['1', '2']);
  assert.deepEqual(dispatcher.scheduler.holdOf(jobOf(jobs, 3), ctx.clock), { reason: 'hourly' });
});

test('a logical factory may not raise a global limit, and a repository that is not allowed stops the start', () => {
  const logical = [{ id: 'alpha', repositories: [HELLO], max_starts_per_hour: 9 }];
  assert.throws(
    () =>
      loadConfig(env({ ...TWO_REPOS, MAX_RUNS_PER_HOUR: '2' }), quiet, process.env, {
        factoryProfiles: profiles(logical),
      }),
    /alpha may not raise max_starts_per_hour above MAX_RUNS_PER_HOUR/,
  );
  const unknown = [{ id: 'alpha', repositories: ['owner/stranger'] }];
  assert.throws(
    () => loadConfig(env(TWO_REPOS), quiet, process.env, { factoryProfiles: profiles(unknown, [HELLO]) }),
    /owner\/stranger, which is not in ALLOWED_REPOS/,
  );
});

test('an ambiguous or malformed logical factory mapping stops the start before anything runs', () => {
  const parse = (logical) => () =>
    parseFactoryProfiles({ profiles: [], logical_factories: logical }, new CheckRegistry());
  assert.throws(
    parse([
      { id: 'alpha', repositories: [HELLO] },
      { id: 'beta', repositories: ['Owner/Hello'] },
    ]),
    /repository owner\/hello is assigned to logical factories alpha and beta/,
  );
  assert.throws(
    parse([
      { id: 'alpha', repositories: [HELLO] },
      { id: 'alpha', repositories: [OTHER] },
    ]),
    /logical factory alpha is defined twice/,
  );
  assert.throws(parse([{ id: 'default', repositories: [HELLO] }]), /reserved/);
  assert.throws(parse([{ id: 'alpha', repositories: [] }]), /at least one repository/);
  assert.throws(parse([{ id: 'alpha', repositories: ['not a repo'] }]), /not of the form owner\/repo/);
  assert.throws(parse([{ id: 'Alpha', repositories: [HELLO] }]), /lowercase letters/);
  assert.throws(parse([{ id: 'alpha', repositories: [HELLO], max_starts_per_hour: 0 }]), /max_starts_per_hour/);
  assert.throws(parse([{ id: 'alpha', repositories: [HELLO], profile: 'x' }]), /unsupported setting: profile/);
});

test('without logical factories the routes, job keys and status are those of a legacy install', async () => {
  const legacy = await build(undefined);
  await legacy.dispatcher.enqueue(event('ai:ready', 1));
  await legacy.dispatcher.enqueue(event('ai:ready', 2));
  await legacy.dispatcher.tick();
  const [first] = legacy.jobs.list();
  assert.equal('logical_factory' in first, false, 'no pin is written');
  assert.equal(factoryIdOf(first), 'default');
  const status = buildStatus({ config: legacy.config, jobs: legacy.jobs, now: ctx.clock });
  assert.equal('logical_factories' in status.limits, false);
  assert.equal(logicalFactoryUsage(undefined, legacy.jobs.list(), ctx.clock).length, 0);
  // The same repositories with every repository in its own profile and no logical factory: the key and the pin are unchanged.
  const withProfiles = await build(profiles(undefined));
  await withProfiles.dispatcher.enqueue(event('ai:ready', 1));
  await withProfiles.dispatcher.tick();
  assert.equal(withProfiles.jobs.list()[0].key, first.key);
  assert.equal('logical_factory' in withProfiles.jobs.list()[0], false);
});

test('a run is pinned to its factory across a restart, and the budget counts the pinned starts', async () => {
  const logical = [{ id: 'alpha', repositories: [HELLO], max_starts_per_hour: 1 }];
  const before = await build(profiles(logical));
  await before.dispatcher.enqueue(event('ai:ready', 1));
  await before.dispatcher.tick();
  await before.jobs.persist(ctx.clock);
  const after = await build(profiles(logical));
  assert.equal(jobOf(after.jobs, 1).logical_factory, 'alpha', 'the pin survives the restart');
  await after.dispatcher.enqueue(event('ai:ready', 2));
  await after.dispatcher.tick();
  assert.deepEqual(startedNumbers(), ['1'], 'the start of the last hour still counts after the restart');
  assert.equal(after.dispatcher.scheduler.holdOf(jobOf(after.jobs, 2), ctx.clock).factory, 'alpha');
  ctx.clock += 3600001;
  await after.dispatcher.tick();
  assert.deepEqual(startedNumbers(), ['1', '2'], 'the budget is free again after an hour');
});

test('a legacy ledger job without a pin counts against the default factory, not the factory its repository joined later', async () => {
  const legacy = await build(undefined);
  await legacy.dispatcher.enqueue(event('ai:ready', 1));
  await legacy.dispatcher.tick();
  await legacy.jobs.persist(ctx.clock);
  const logical = [{ id: 'alpha', repositories: [HELLO], max_starts_per_hour: 1 }];
  const upgraded = await build(profiles(logical));
  assert.equal('logical_factory' in jobOf(upgraded.jobs, 1), false, 'the legacy job is not rewritten');
  await upgraded.dispatcher.enqueue(event('ai:ready', 2));
  await upgraded.dispatcher.tick();
  assert.deepEqual(startedNumbers(), ['1', '2'], 'the first alpha start is not used up by the legacy run');
  assert.equal(jobOf(upgraded.jobs, 2).logical_factory, 'alpha');
});

test('a repository reassigned while it has running jobs keeps them in the factory they started under', async () => {
  const logical = [
    { id: 'alpha', repositories: [HELLO], max_concurrent: 1 },
    { id: 'beta', repositories: [OTHER] },
  ];
  const before = await build(profiles(logical), { ALLOWED_REPOS: HELLO + ',' + OTHER + ',owner/third' });
  await before.dispatcher.enqueue(event('ai:ready', 1));
  await before.dispatcher.tick();
  await before.jobs.persist(ctx.clock);
  // Hello moves to beta, which allows one run at once; the run in flight stays with alpha.
  const moved = [
    { id: 'alpha', repositories: ['owner/third'] },
    { id: 'beta', repositories: [OTHER, HELLO], max_concurrent: 1 },
  ];
  const after = await build(profiles(moved), { ALLOWED_REPOS: HELLO + ',' + OTHER + ',owner/third' });
  assert.equal(jobOf(after.jobs, 1).logical_factory, 'alpha', 'the running job is not moved');
  const usage = () =>
    Object.fromEntries(
      logicalFactoryUsage(after.config.factoryProfiles, after.jobs.list(), ctx.clock).map((f) => [f.id, f.running]),
    );
  assert.deepEqual(usage(), { alpha: 1, beta: 0 });
  await after.dispatcher.enqueue(event('ai:ready', 2));
  await after.dispatcher.tick();
  assert.deepEqual(startedNumbers(), ['1', '2'], 'beta does not count the run of alpha against its own limit');
  assert.equal(jobOf(after.jobs, 2).logical_factory, 'beta');
  assert.deepEqual(usage(), { alpha: 1, beta: 1 });
});

test('the status shows each logical factory with its budget and its use now', async () => {
  const logical = [
    { id: 'alpha', repositories: [HELLO], max_concurrent: 1, max_starts_per_hour: 3 },
    { id: 'beta', repositories: [OTHER] },
  ];
  const { config, jobs, dispatcher } = await build(profiles(logical));
  await dispatcher.enqueue(event('ai:ready', 1));
  await dispatcher.enqueue(event('ai:ready', 2));
  await dispatcher.enqueue(other('ai:ready', 3));
  await dispatcher.tick();
  const { limits } = buildStatus({ config, jobs, now: ctx.clock });
  assert.deepEqual(limits.logical_factories, [
    { id: 'alpha', repositories: [HELLO], max_concurrent: 1, max_starts_per_hour: 3, running: 1, started_last_hour: 1 },
    {
      id: 'beta',
      repositories: [OTHER],
      max_concurrent: null,
      max_starts_per_hour: null,
      running: 1,
      started_last_hour: 1,
    },
  ]);
});
