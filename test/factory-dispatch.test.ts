// @ts-nocheck -- replay fixtures share the deliberately loose direct test helpers.
// What a factory profile does to the runs of its repository (README, "Factory profiles and workflow checks").

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { explainFactories, routeWithin } from '#src/agent/factory-routes.js';
import { iterationLimitOf } from '#src/agent/preflight.js';
import { buildQueue } from '#src/agent/queue.js';
import { loadConfig } from '#src/config.js';
import { parseFactoryProfiles } from '#src/runtime/config/factory-profiles.js';
import { CheckRegistry } from '#src/runtime/extensions.js';
import { JobStore } from '#src/store/jobs.js';
import {
  buildDelivery,
  ctx,
  createDispatcher,
  DELIVERY_ROUTES,
  ESCALATE,
  env,
  escalating,
  event,
  FREE,
  fakeApi,
  falling,
  PLANNER,
  prEvent,
  quiet,
  starts,
  WORKER,
} from './helpers/direct.ts';

const factories = (profile, repository = 'owner/hello', overrides) =>
  parseFactoryProfiles(
    {
      profiles: [{ id: 'standard', version: 3, ...profile }],
      factories: [{ repository, profile: 'standard', ...(overrides ? { overrides } : {}) }],
    },
    new CheckRegistry(),
  );

async function build(profiles, extra = {}) {
  const config = loadConfig(env(extra), quiet, process.env, { factoryProfiles: profiles });
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  return { config, jobs, dispatcher: createDispatcher(config, jobs, fakeApi(), quiet, () => ctx.clock) };
}
const other = (label, number) => ({
  ...event(label, number),
  repository: { full_name: 'owner/other', clone_url: 'https://forge.example/owner/other.git', default_branch: 'main' },
});
const reasonOf = (dispatcher, number) => {
  const view = buildQueue(dispatcher, 'owner/hello', ctx.clock);
  return [...view.startable, ...view.waiting].find((entry) => entry.issue === number)?.reason;
};
const TWO_REPOS = { ALLOWED_REPOS: 'owner/hello,owner/other', MAX_CONCURRENT_PER_TIER: '5' };

test('a run of a factory repository starts with the tighter of route and profile limits and keeps the revision on its job', async () => {
  const profiles = factories({ max_iterations: 60, max_budget: 2 });
  const { jobs, dispatcher } = await build(profiles, TWO_REPOS);
  await dispatcher.enqueue(event('ai:plan', 1));
  await dispatcher.enqueue(other('ai:plan', 2));
  await dispatcher.tick();
  const [own, free] = [1, 2].map((n) => starts().find((call) => call.body.tags.issue === String(n)).body);
  assert.equal(own.max_iterations, 60, 'the profile is tighter than the 80 of the route');
  assert.equal(own.max_budget_per_run, 1.5, 'the route is tighter than the 2 of the profile');
  assert.equal(free.max_iterations, 80, 'a repository without a factory keeps the limits of the route');
  const jobOf = (n) => jobs.list().find((job) => job.event.issue.number === n);
  assert.deepEqual(jobOf(1).factory, {
    profile: 'standard',
    version: 3,
    revision: profiles.factories[0].revision,
    max_iterations: 60,
  });
  assert.equal(jobOf(2).factory, undefined);
});

test('a profile without limits changes nothing about a start except the recorded revision', async () => {
  const { jobs, dispatcher } = await build(factories({}));
  await dispatcher.enqueue(event('ai:plan'));
  await dispatcher.tick();
  assert.equal(starts()[0].body.max_iterations, 80);
  assert.equal(starts()[0].body.max_budget_per_run, 1.5);
  assert.equal(starts()[0].body.agent_profile_id, PLANNER);
  assert.equal(jobs.list()[0].factory.version, 3);
});

test('a route of a tier the profile does not allow is held without a request, and the queue names the tier', async () => {
  const { jobs, dispatcher } = await build(factories({ allowed_tiers: ['free'] }), TWO_REPOS);
  await dispatcher.enqueue(event('ai:plan', 1));
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.equal(jobs.list()[0].status, 'queued');
  assert.deepEqual(dispatcher.scheduler.holdOf(jobs.list()[0], ctx.clock), { reason: 'profile', tier: 'strong' });
  assert.equal(reasonOf(dispatcher, 1), 'tier strong not allowed by the factory profile');
  assert.equal(dispatcher.idleReporter.idleState().reasons.profile, 1);
  await dispatcher.enqueue(event('ai:ready', 3));
  await dispatcher.enqueue(other('ai:plan', 2));
  await dispatcher.tick();
  assert.deepEqual(
    starts()
      .map((call) => call.body.tags.issue)
      .sort(),
    ['2', '3'],
    'an allowed tier and another repository still start',
  );
});

test('a run never falls back to a tier the profile does not allow, it waits for the quota of its own tier', async () => {
  const held = await build(factories({ allowed_tiers: ['cheap'] }), falling());
  held.dispatcher.scheduler.cooldowns.set('cheap', ctx.clock + 60000);
  await held.dispatcher.enqueue(event('ai:ready'));
  await held.dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.equal(held.dispatcher.scheduler.holdOf(held.jobs.list()[0], ctx.clock).reason, 'quota');
  ctx.clock += 60001;
  await held.dispatcher.tick();
  assert.equal(starts()[0].body.agent_profile_id, WORKER);
});

test('a quota hold does not move a run off a tier the profile forbids onto its allowed fallback', async () => {
  const { jobs, dispatcher } = await build(factories({ allowed_tiers: ['free'] }), falling());
  dispatcher.scheduler.cooldowns.set('cheap', ctx.clock + 60000);
  await dispatcher.enqueue(event('ai:ready'));
  await dispatcher.tick();
  assert.equal(starts().length, 0);
  assert.equal(dispatcher.scheduler.holdOf(jobs.list()[0], ctx.clock).reason, 'profile');
});

test('the last round stays on its own route when the profile does not allow the tier of the escalation', async () => {
  const { jobs, dispatcher } = await build(
    factories({ allowed_tiers: ['free', 'default', 'cheap'] }),
    escalating({ ESCALATE_FROM_ROUND: '1' }),
  );
  await dispatcher.enqueue(prEvent());
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  assert.notEqual(starts()[0].body.agent_profile_id, ESCALATE);
  assert.equal(jobs.list()[0].escalated, undefined);
});

test('max_concurrent of a profile limits the runs of its repository and leaves the others their slots', async () => {
  const { jobs, dispatcher } = await build(factories({ max_concurrent: 1 }), TWO_REPOS);
  for (const queued of [event('ai:ready', 1), event('ai:ready', 2), other('ai:ready', 3), other('ai:ready', 4)])
    await dispatcher.enqueue(queued);
  await dispatcher.tick();
  const running = jobs.list('running').map((job) => job.event.issue.number);
  assert.deepEqual(running.sort(), [1, 3, 4]);
  const waiting = jobs.list('queued')[0];
  assert.deepEqual(dispatcher.scheduler.holdOf(waiting, ctx.clock), { reason: 'concurrency', scope: 'repository' });
  assert.equal(reasonOf(dispatcher, 2), 'repository limit (factory profile)');
});

test('a run in flight keeps the revision it started with when a restart brings another profile version', async () => {
  const before = await build(factories({ max_iterations: 60 }), { MAX_CONCURRENT_PER_TIER: '1' });
  await before.dispatcher.enqueue(event('ai:plan', 1));
  await before.dispatcher.enqueue(event('ai:plan', 2));
  await before.dispatcher.tick();
  const first = before.jobs.list('running')[0].factory;
  await before.jobs.persist(ctx.clock);
  const changed = factories({ max_iterations: 30 });
  const after = await build(changed, { MAX_CONCURRENT_PER_TIER: '1' });
  await after.dispatcher.tick();
  const running = after.jobs.list('running')[0];
  assert.deepEqual(running.factory, first, 'the running job is not touched');
  ctx.states[running.conversation_id] = 'finished';
  ctx.clock += 60000;
  await after.dispatcher.tick();
  await after.dispatcher.tick();
  const next = after.jobs.list().find((job) => job.event.issue.number === 2);
  assert.equal(next.factory.revision, changed.factories[0].revision, 'the next start takes the new profile');
  assert.equal(starts().at(-1).body.max_iterations, 30);
  assert.deepEqual(after.jobs.list().find((job) => job.event.issue.number === 1).factory, first);
});

test('an extended run does not pass the iteration limit of the profile', () => {
  assert.equal(iterationLimitOf(100, { max_iterations_extended: true }, 150), 150);
  assert.equal(iterationLimitOf(100, { max_iterations_extended: true }, null), 200);
  assert.equal(iterationLimitOf(100, {}, 150), 100);
});

test('a route without a factory is handed back as it is', () => {
  const config = loadConfig(env(falling()));
  const route = config.routes.get('ai:ready');
  assert.equal(routeWithin(config, 'owner/hello', route), route);
  config.factoryProfiles = factories({ allowed_tiers: ['free'] }, 'owner/other');
  assert.equal(routeWithin(config, 'owner/hello', route), route);
});

test('the explanation of a factory lists what becomes of every route', () => {
  const config = loadConfig(env(falling()));
  const [factory] = explainFactories(factories({ allowed_tiers: ['cheap'], max_iterations: 50 }), config.routes);
  assert.equal(factory.repository, 'owner/hello');
  assert.deepEqual(factory.routes[0], {
    route: 'ai:ready',
    tier: 'cheap',
    starts: true,
    max_iterations: 50,
    max_budget: null,
    escalate_to: null,
    fallback_to: null,
  });
  assert.deepEqual(
    factory.routes.map((route) => route.starts),
    [true, false, false],
  );
});

test('the explain command prints the same settings for the same file and refuses a profile that relaxes', async () => {
  const cli = fileURLToPath(new URL('../tools/explain-factories.ts', import.meta.url));
  const run = (path) => spawnSync(process.execPath, [cli, path], { encoding: 'utf8', timeout: 20000, env: {} });
  const file = join(ctx.dir, 'config.yaml');
  const write = (overrides) =>
    writeFile(
      file,
      stringify({
        version: 1,
        openHands: { routes: { 'ai:ready': { profile: FREE, tier: 'free' } } },
        factory_profiles: {
          profiles: [{ id: 'standard', version: 1, max_budget: 1, overridable: ['max_budget'] }],
          factories: [{ repository: 'owner/hello', profile: 'standard', overrides }],
        },
      }),
    );
  await write({ max_budget: 0.5 });
  const first = run(file);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout)[0].routes[0].max_budget, 0.5);
  assert.equal(run(file).stdout, first.stdout);
  await write({ max_budget: 2 });
  const refused = run(file);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /may not raise max_budget above the profile/);
  assert.equal(run(join(ctx.dir, 'missing.yaml')).status, 2);
});

test('a second empty run is not escalated to a tier the profile does not allow, the human is called instead', async () => {
  const t = await buildDelivery({ extra: { LABEL_ROUTES: DELIVERY_ROUTES } });
  t.dispatcher.config.factoryProfiles = factories({ allowed_tiers: ['free'] });
  await t.end();
  await t.end();
  assert.equal(t.job.status, 'failed');
  assert.equal(t.job.escalated, undefined);
  assert.equal(starts().length, 2);
  assert.match(t.comments()[0], /finished twice without a pull request/);
});

test('a held release is not held by a profile, since it runs isolated and uses no route', async () => {
  const routes = JSON.stringify({
    'ai:ready': { profile: WORKER, tier: 'free' },
    'ai:release': { profile: ESCALATE, tier: 'strong', on: 'release' },
  });
  const { jobs, dispatcher } = await build(factories({ allowed_tiers: ['free'] }), {
    LABEL_ROUTES: routes,
    HUMAN_LOGIN: 'marcel',
    RELEASE_REPOS: JSON.stringify({ 'owner/hello': {} }),
  });
  const job = jobs.add({
    key: 'owner/hello#9:ai:release',
    label: 'ai:release',
    event: event('ai:release', 9),
    status: 'queued',
    created: ctx.clock,
  });
  assert.equal(dispatcher.scheduler.holdOf(job, ctx.clock), null);
});
