// @ts-nocheck -- shares the direct dispatch fixtures.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { loadConfig } from '../src/config.ts';
import { JobStore } from '../src/store/jobs.ts';
import {
  API,
  CHANGES,
  ESCALATE,
  PLANNER,
  WORKER,
  ctx,
  env,
  event,
  fakeApi,
  fakeForgejo,
  prEvent,
  starts,
} from './helpers/direct.ts';

const DEFAULT = 'fixture-default-token';
const ROUTE = 'fixture-route-token';
const FALLBACK = 'fixture-fallback-token';
const routes = {
  'ai:plan': { profile: PLANNER, tier: 'strong' },
  'ai:ready': { profile: WORKER, tier: 'cheap', fallback_to: 'ai:backup', escalate_to: 'ai:backup' },
  'ai:backup': { profile: ESCALATE, tier: 'strong' },
  'ai:changes': { profile: CHANGES, tier: 'cheap', on: 'pull_request' },
};

function setup({ custom = {}, extra = {}, identity = () => undefined } = {}) {
  const identities = [];
  const log = [];
  const config = loadConfig(
    env({
      LABEL_ROUTES: JSON.stringify({ ...routes, ...custom }),
      FORGE_URL: 'https://forge.example',
      FORGE_TOKEN: DEFAULT,
      ROUTE_TOKEN: ROUTE,
      BACKUP_TOKEN: FALLBACK,
      AGENT_SECRETS: 'FORGE_TOKEN,ROUTE_TOKEN,BACKUP_TOKEN',
      ...extra,
    }),
  );
  const jobs = new JobStore(join(ctx.dir, 'scope-launch.json'));
  const api = fakeApi();
  const forge = fakeForgejo({
    ['GET ' + API + '/issues/1/dependencies']: [],
    ['GET ' + API + '/pulls/34']: { state: 'open', merged: false, head: { sha: 'a'.repeat(40) } },
  });
  const dispatcher = new Dispatcher(
    config,
    jobs,
    async (url, request) => {
      if (!String(url).startsWith('https://forge.example/')) return api(url, request);
      if (String(url).endsWith('/api/v1/user')) {
        const token = new Headers(request.headers).get('authorization')?.split(/\s+/).at(-1);
        identities.push(token);
        const login = identity(token);
        return login === undefined ? Response.json({}, { status: 503 }) : Response.json({ login });
      }
      return forge.send(url, request);
    },
    { error: (...args) => log.push(args.join(' ')) },
    () => ctx.clock,
  );
  const add = (e = event('ai:ready')) =>
    jobs.add({
      key: 'owner/hello#' + e.issue.number + ':' + e.label,
      event: e,
      label: e.label,
      status: 'queued',
      created: ctx.clock,
    });
  return { dispatcher, jobs, add, identities, log };
}

test('tick persists only the normalized identity for the actual worker token, even on a fallback profile', async () => {
  const { dispatcher, jobs, add, identities } = setup({
    identity: (token) => (token === ROUTE ? '  Work.er-1  ' : undefined),
  });
  // Only reviews may configure route tokens today; pin the existing scheduler mapping defensively.
  dispatcher.config.routes.get('ai:ready').forgejoTokenSecret = 'ROUTE_TOKEN';
  dispatcher.config.routes.get('ai:backup').forgejoTokenSecret = 'BACKUP_TOKEN';
  dispatcher.cooldowns.set('cheap', ctx.clock + 100_000);
  const job = add();
  await dispatcher.tick();
  assert.equal(job.status, 'running');
  assert.equal(starts().length, 1);
  assert.equal(starts()[0].body.agent_profile_id, ESCALATE);
  assert.ok(starts()[0].body.secrets.FORGEJO_TOKEN.value === ROUTE);
  assert.ok(identities.length === 1 && identities[0] === ROUTE);
  assert.deepEqual(job.scope_launch, { login: 'work.er-1' });
  const disk = await readFile(jobs.file, 'utf8');
  assert.ok(![DEFAULT, ROUTE, FALLBACK].some((token) => disk.includes(token)));
  const loaded = new JobStore(jobs.file);
  await loaded.load();
  assert.deepEqual(loaded.jobs.get(job.id).scope_launch, job.scope_launch);
});

test('an escalated issue uses its unchanged launched token, not the escalation route token', async () => {
  const { dispatcher, add, identities } = setup({
    identity: (token) => (token === DEFAULT ? 'default-worker' : 'different-worker'),
  });
  dispatcher.config.routes.get('ai:backup').forgejoTokenSecret = 'BACKUP_TOKEN';
  const job = add();
  job.escalated = true;
  await dispatcher.startJob(job, ctx.clock);
  assert.equal(starts().length, 1);
  assert.equal(starts()[0].body.agent_profile_id, ESCALATE);
  assert.ok(starts()[0].body.secrets.FORGEJO_TOKEN.value === DEFAULT);
  assert.ok(identities.length === 1 && identities[0] === DEFAULT);
  assert.deepEqual(job.scope_launch, { login: 'default-worker' });
});

test('direct PR follow-up uses the default launched token and reads the identity again on replacement', async () => {
  let login = 'first';
  const { dispatcher, add, identities } = setup({ identity: (token) => (token === DEFAULT ? login : undefined) });
  const job = add(prEvent());
  await dispatcher.startJob(job, ctx.clock);
  assert.equal(job.status, 'running');
  assert.deepEqual(job.scope_launch, { login: 'first' });
  assert.equal(job.round_start_head, 'a'.repeat(40));
  assert.ok(starts()[0].body.secrets.FORGEJO_TOKEN.value === DEFAULT);
  login = 'second';
  job.status = 'queued';
  await dispatcher.startJob(job, ++ctx.clock);
  assert.deepEqual(job.scope_launch, { login: 'second' });
  assert.ok(identities.length === 2 && identities.every((token) => token === DEFAULT));
});

test('a default token claimed by a different route is neither injected nor used as a fallback identity', async () => {
  const { dispatcher, add, identities } = setup({ identity: () => 'must-not-be-used' });
  // Public configuration forbids a route claiming this alias; exercise Scheduler's defensive exclusion directly.
  dispatcher.config.routes.get('ai:backup').forgejoTokenSecret = 'FORGEJO_TOKEN';
  const job = add();
  await dispatcher.startJob(job, ctx.clock);
  assert.equal(job.status, 'running');
  assert.equal(starts()[0].body.secrets.FORGEJO_TOKEN, undefined);
  assert.equal(identities.length, 0);
  assert.equal(job.scope_launch, undefined);
});

test('an unsuccessful start or failed identity refresh cannot keep stale evidence', async () => {
  let identity = 'first';
  const { dispatcher, add, identities, log } = setup({ identity: () => identity });
  const job = add();
  await dispatcher.startJob(job, ctx.clock);
  assert.deepEqual(job.scope_launch, { login: 'first' });
  job.status = 'queued';
  ctx.failStarts = true;
  await dispatcher.startJob(job, ++ctx.clock);
  assert.equal(job.scope_launch, undefined);
  assert.equal(identities.length, 1);

  ctx.failStarts = false;
  identity = undefined;
  job.status = 'queued';
  job.scope_launch = { login: 'old' };
  await dispatcher.startJob(job, ++ctx.clock);
  assert.equal(job.status, 'running');
  assert.equal(job.scope_launch, undefined);
  assert.equal(identities.length, 2);
  assert.ok(![DEFAULT, ROUTE, FALLBACK].some((token) => log.some((line) => line.includes(token))));
});

for (const [label, makeEvent, extra, status] of [
  ['planner', () => event('ai:plan'), {}, 'running'],
  ['reviewer', () => ({ ...prEvent(), label: 'ci:success' }), {}, 'running'],
  ['bot PR', () => prEvent([], { bot: true }), {}, 'running'],
  ['dry run', () => event('ai:ready'), { DRY_RUN: '1' }, 'dry'],
]) {
  test(label + ' does not capture handback identity', async () => {
    const custom = label === 'reviewer' ? { 'ci:success': { profile: CHANGES, tier: 'cheap', on: 'ci_success' } } : {};
    const { dispatcher, add, identities } = setup({ extra, custom, identity: () => 'not-a-worker' });
    const job = add(makeEvent());
    job.scope_launch = { login: 'old' };
    await dispatcher.startJob(job, ctx.clock);
    assert.equal(job.status, status);
    assert.equal(starts().length, status === 'dry' ? 0 : 1);
    assert.equal(identities.length, 0);
    assert.equal(job.scope_launch, undefined);
  });
}
