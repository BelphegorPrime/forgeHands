import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { JobStore } from '../src/store/jobs.ts';
import type { Fetch, JobStatus } from '../src/types.ts';
import { createWorld } from './helpers/world.ts';

const repo = 'owner/e2e';
const endpoint = '/api/conversations/';
const logger = { error() {} };
const ok = (state: string) => Response.json({ execution_status: state });

async function fixture(t: TestContext, reply: (method: string, path: string) => Response, dry = false) {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-quiesce-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'jobs.json');
  const config = loadConfig({
    FORGE_WEBHOOK_SECRET: 'test-secret-for-e2e-recovery',
    OPENHANDS_API_URL: 'https://openhands.example',
    OPENHANDS_API_KEY: 'k'.repeat(24),
    ALLOWED_REPOS: repo,
    LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222', tier: 'free' } }),
    ...(dry ? { DRY_RUN: '1' } : {}),
  });
  if (config.mode !== 'direct') throw new Error('test requires direct mode');
  const jobs = new JobStore(file, logger);
  const calls: string[] = [];
  const send: Fetch = async (url, init) => {
    const parsed = new URL(String(url));
    assert.equal(parsed.origin, 'https://openhands.example');
    assert.ok(init?.signal instanceof AbortSignal);
    const method = init?.method ?? 'GET';
    calls.push(method + ' ' + parsed.pathname);
    return reply(method, parsed.pathname);
  };
  const dispatcher = new Dispatcher(config, jobs, send, logger);
  const add = (status: JobStatus, number = 5, repository = repo, pull?: number, id?: string) =>
    jobs.add({
      status,
      created: Date.now(),
      key: repository + '#' + number + ':ai:ready',
      label: 'ai:ready',
      conversation_id: id,
      event: {
        type: 'issues.labeled',
        source: 'forgejo',
        sender: { login: null },
        repository: { full_name: repository, clone_url: null, html_url: null, default_branch: 'main' },
        issue: { number, title: 'fixture', body: '', html_url: null, comments: 0, labels: [] },
        ...(pull === undefined
          ? {}
          : { pull_request: { number: pull, head_ref: 'ai/issue-' + number, html_url: null } }),
      },
    });
  const reload = async () => {
    const disk = new JobStore(file, logger);
    await disk.load();
    return disk;
  };
  return { dispatcher, jobs, add, calls, reload };
}

test('drains only owned issue and pull jobs; pauses one shared owned conversation until GET proves inactive', async (t) => {
  const id = 'test/conv';
  const path = endpoint + encodeURIComponent(id);
  const states = ['running', 'running', 'paused'];
  const f = await fixture(t, (method, p) => {
    if (method === 'POST' && p === path + '/pause') return new Response(null, { status: 202 });
    assert.equal(method, 'GET');
    assert.equal(p, path);
    return ok(states.shift()!);
  });
  const queued = f.add('queued');
  const retained = f.add('waiting', 5, repo, undefined, id);
  const owned = f.add('running', 5, repo, 27, id);
  const otherRepo = f.add('queued', 5, 'owner/other');
  const otherPull = f.add('queued', 5, repo, 28);
  queued.next_try = Date.now() + 1000;
  retained.waiting_for = [4];
  retained.waiting_for_files = [6];
  retained.waiting_for_run = true;
  retained.retry_at = Date.now() + 1000;
  await f.jobs.persist();
  await f.dispatcher.quiesceE2eJobs('OWNER/E2E', [5], [27]);
  assert.deepEqual(f.calls, ['GET ' + path, 'POST ' + path + '/pause', 'GET ' + path, 'GET ' + path]);
  const rows = (await f.reload()).jobs;
  for (const original of [queued, retained, owned]) {
    const row = rows.get(original.id)!;
    assert.equal(row.status, 'deleted');
    assert.ok(row.finished);
    assert.match(row.result ?? '', /^dropped:/);
    for (const key of ['waiting_for', 'waiting_for_files', 'waiting_for_run', 'next_try', 'retry_at'])
      assert.equal(Object.hasOwn(row, key), false);
  }
  assert.equal(rows.get(otherRepo.id)?.status, 'queued');
  assert.equal(rows.get(otherPull.id)?.status, 'queued');
});

test('inactive and absent jobs do not pause; a pause 404 requires a confirming GET', async (t) => {
  let first = true;
  const f = await fixture(t, (method, path) => {
    if (path === endpoint + 'inactive') return Response.json({ status: 'finished' });
    if (path === endpoint + 'pause404' && method === 'GET' && first) {
      first = false;
      return ok('running');
    }
    return new Response(null, { status: 404 });
  });
  for (const id of ['inactive', 'absent', 'pause404']) f.add('running', 5, repo, undefined, id);
  await f.dispatcher.quiesceE2eJobs(repo, [5], []);
  assert.deepEqual(
    f.calls.filter((call) => call.startsWith('POST')),
    ['POST ' + endpoint + 'pause404/pause'],
  );
  assert.equal(f.calls.filter((call) => call === 'GET ' + endpoint + 'pause404').length, 2);
  assert.equal((await f.reload()).list().filter((row) => row.status === 'deleted').length, 3);
});

test('startup recovery deletes the ledger row for an idle conversation without pausing', async (t) => {
  const f = await fixture(t, () => ok('idle'));
  const row = f.add('running', 5, repo, undefined, 'idle');
  await f.jobs.persist();
  await f.dispatcher.quiesceE2eJobs(repo, [5], []);
  assert.deepEqual(f.calls, ['GET ' + endpoint + 'idle']);
  assert.equal((await f.reload()).jobs.get(row.id)?.status, 'deleted');
});

test('pause failure leaves its row active while earlier confirmed cleanup is durable', async (t) => {
  const f = await fixture(t, (method) => (method === 'POST' ? new Response(null, { status: 502 }) : ok('running')));
  const queued = f.add('queued');
  const active = f.add('running', 5, repo, undefined, 'cannot-pause');
  await f.jobs.persist();
  await assert.rejects(f.dispatcher.quiesceE2eJobs(repo, [5], []), /Could not pause/);
  assert.deepEqual(f.calls, ['GET ' + endpoint + 'cannot-pause', 'POST ' + endpoint + 'cannot-pause/pause']);
  const rows = (await f.reload()).jobs;
  assert.equal(rows.get(queued.id)?.status, 'deleted');
  assert.equal(rows.get(active.id)?.status, 'running');
});

test('polling an active conversation that never stops is bounded', async (t) => {
  const f = await fixture(t, (method) => (method === 'POST' ? new Response(null, { status: 202 }) : ok('running')));
  const active = f.add('running', 5, repo, undefined, 'still-running');
  await f.jobs.persist();
  await assert.rejects(f.dispatcher.quiesceE2eJobs(repo, [5], []), /Timed out/);
  assert.equal(f.calls.length, 10);
  assert.equal((await f.reload()).jobs.get(active.id)?.status, 'running');
});

test('shared, unidentified and dry-run jobs fail closed without contacting OpenHands', async (t) => {
  const noCall = () => {
    throw new Error('unexpected OpenHands request');
  };
  const shared = await fixture(t, noCall);
  shared.add('queued', 5, repo, undefined, 'shared');
  shared.add('running', 5, 'owner/unrelated', undefined, 'shared');
  await assert.rejects(shared.dispatcher.quiesceE2eJobs(repo, [5], []), /shared/);
  const unidentified = await fixture(t, noCall);
  unidentified.add('running');
  await assert.rejects(unidentified.dispatcher.quiesceE2eJobs(repo, [5], []), /without a conversation ID/);
  const dry = await fixture(t, noCall, true);
  const row = dry.add('running', 5, repo, undefined, 'dry');
  await dry.jobs.persist();
  await assert.rejects(dry.dispatcher.quiesceE2eJobs(repo.toUpperCase(), [5], []), /dry-run/);
  assert.equal((await dry.reload()).jobs.get(row.id)?.status, 'running');
  assert.deepEqual([...shared.calls, ...unidentified.calls, ...dry.calls], []);
});

test('failed persistence restores selection and retry safely commits the same transition', async (t) => {
  const f = await fixture(t, () => ok('paused'));
  const active = f.add('waiting', 5, repo, undefined, 'repeat');
  active.waiting_for = [4];
  await f.jobs.persist();
  const persist = f.jobs.persist.bind(f.jobs);
  f.jobs.persist = async () => {
    throw new Error('storage unavailable');
  };
  await assert.rejects(f.dispatcher.quiesceE2eJobs(repo, [5], []), /storage unavailable/);
  assert.equal(active.status, 'waiting');
  assert.deepEqual(active.waiting_for, [4]);
  assert.equal(active.result, undefined);
  assert.equal((await f.reload()).jobs.get(active.id)?.status, 'waiting');
  f.jobs.persist = persist;
  await f.dispatcher.quiesceE2eJobs(repo, [5], []);
  assert.equal((await f.reload()).jobs.get(active.id)?.status, 'deleted');
  assert.deepEqual(f.calls, ['GET ' + endpoint + 'repeat', 'GET ' + endpoint + 'repeat']);
});

// The restart cases: a ledger seeded and persisted by one store, loaded by a new one, and a dispatcher built only from the loaded store that
// talks to the replay harness's shared OpenHands fake instead of a private responder.
async function restarted(t: TestContext, seed: (add: ReturnType<typeof seeder>) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-quiesce-restart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'jobs.json');
  const config = loadConfig({
    FORGE_WEBHOOK_SECRET: 'test-secret-for-e2e-recovery',
    OPENHANDS_API_URL: 'https://openhands.example',
    OPENHANDS_API_KEY: 'k'.repeat(24),
    ALLOWED_REPOS: repo,
    LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222', tier: 'free' } }),
  });
  if (config.mode !== 'direct') throw new Error('test requires direct mode');
  const before = new JobStore(file, logger);
  const rows = new Map<string, string>();
  seed(seeder(before, rows));
  await before.persist();
  const jobs = new JobStore(file, logger);
  await jobs.load();
  const world = createWorld(0, () => Date.now()) as unknown as {
    send: Fetch;
    openhands: string[];
    writes: string[];
    conversations: Record<string, string>;
    pauses: Record<string, { settle?: number; fail?: number }>;
  };
  const dispatcher = new Dispatcher(config, jobs, world.send, logger);
  const reopen = async () => {
    const disk = new JobStore(file, logger);
    await disk.load();
    return (name: string) => disk.jobs.get(rows.get(name)!)?.status;
  };
  return { dispatcher, world, jobs, reopen };
}
function seeder(store: JobStore, rows: Map<string, string>) {
  return (name: string, status: JobStatus, number = 5, repository = repo, pull?: number, id?: string) => {
    const job = store.add({
      status,
      created: Date.now(),
      key: repository + '#' + number + ':ai:ready',
      label: 'ai:ready',
      conversation_id: id,
      event: {
        type: 'issues.labeled',
        source: 'forgejo',
        sender: { login: null },
        repository: { full_name: repository, clone_url: null, html_url: null, default_branch: 'main' },
        issue: { number, title: 'fixture', body: '', html_url: null, comments: 0, labels: [] },
        ...(pull === undefined
          ? {}
          : { pull_request: { number: pull, head_ref: 'ai/issue-' + number, html_url: null } }),
      },
    });
    rows.set(name, job.id);
    return job;
  };
}
const openhands = (world: { openhands: string[] }) =>
  world.openhands.map((call) => call.replace(/^(\w+) \/api\/conversations\//, '$1 '));

test('after a restart the reloaded ledger is quiesced through the replay fake: scoped rows drop, a running owned job is paused until GET reads inactive', async (t) => {
  const f = await restarted(t, (add) => {
    add('queued', 'queued');
    const waiting = add('waiting', 'waiting', 5, repo, undefined, 'conv-w');
    waiting.waiting_for = [4];
    waiting.waiting_for_run = true;
    add('owned', 'running', 5, repo, 27, 'conv-w');
    add('otherRepo', 'queued', 5, 'owner/other');
    add('otherPull', 'queued', 5, repo, 28);
    add('collidingRunning', 'running', 6, 'owner/other', undefined, 'conv-other');
  });
  f.world.conversations['conv-w'] = 'running';
  f.world.conversations['conv-other'] = 'running';
  f.world.pauses['conv-w'] = { settle: 2 };
  await f.dispatcher.quiesceE2eJobs(repo, [5], [27]);
  assert.deepEqual(openhands(f.world), ['GET conv-w', 'POST conv-w/pause', 'GET conv-w', 'GET conv-w', 'GET conv-w']);
  assert.equal(f.world.conversations['conv-w'], 'paused');
  assert.equal(f.world.conversations['conv-other'], 'running');
  assert.deepEqual(f.world.writes, ['POST /api/conversations/conv-w/pause']);
  const status = await f.reopen();
  for (const name of ['queued', 'waiting', 'owned']) assert.equal(status(name), 'deleted', name);
  assert.equal(status('otherRepo'), 'queued');
  assert.equal(status('otherPull'), 'queued');
  assert.equal(status('collidingRunning'), 'running');
});

test('after a restart an already finished conversation is cleaned up without a pause', async (t) => {
  const f = await restarted(t, (add) => {
    add('done', 'running', 5, repo, undefined, 'conv-done');
    add('kept', 'running', 6, repo, 30, 'conv-kept');
  });
  f.world.conversations['conv-done'] = 'finished';
  f.world.conversations['conv-kept'] = 'running';
  await f.dispatcher.quiesceE2eJobs(repo, [5], []);
  assert.deepEqual(openhands(f.world), ['GET conv-done']);
  assert.deepEqual(f.world.writes, []);
  const status = await f.reopen();
  assert.equal(status('done'), 'deleted');
  assert.equal(status('kept'), 'running');
});

test('after a restart an empty OpenHands inventory answers 404 and cleanup succeeds without a pause', async (t) => {
  const f = await restarted(t, (add) => {
    add('gone', 'running', 5, repo, undefined, 'conv-gone');
    add('unstarted', 'queued');
    add('other', 'queued', 5, 'owner/other');
  });
  assert.deepEqual(f.world.conversations, {});
  await f.dispatcher.quiesceE2eJobs(repo, [5], []);
  assert.deepEqual(openhands(f.world), ['GET conv-gone']);
  assert.deepEqual(f.world.writes, []);
  const status = await f.reopen();
  assert.equal(status('gone'), 'deleted');
  assert.equal(status('unstarted'), 'deleted');
  assert.equal(status('other'), 'queued');
});

test('after a restart a pause error that leaves the conversation running rejects, never resumes and keeps the row active', async (t) => {
  const f = await restarted(t, (add) => {
    add('unstarted', 'queued');
    add('stuck', 'running', 5, repo, undefined, 'conv-stuck');
    add('later', 'running', 5, repo, undefined, 'conv-later');
    add('other', 'running', 6, 'owner/other', undefined, 'conv-other');
  });
  for (const id of ['conv-stuck', 'conv-later', 'conv-other']) f.world.conversations[id] = 'running';
  f.world.pauses['conv-stuck'] = { fail: 502 };
  await assert.rejects(f.dispatcher.quiesceE2eJobs(repo, [5], []), /Could not pause E2E conversation \(HTTP 502\)/);
  const calls = openhands(f.world);
  assert.equal(calls.filter((call) => call.startsWith('POST')).length, 1);
  assert.ok(calls.includes('POST conv-stuck/pause'));
  assert.equal(
    calls.some((call) => /resume/.test(call)),
    false,
  );
  assert.equal(f.world.conversations['conv-stuck'], 'running');
  const status = await f.reopen();
  assert.equal(status('unstarted'), 'deleted');
  assert.equal(status('stuck'), 'running');
  assert.equal(status('other'), 'running');
});
