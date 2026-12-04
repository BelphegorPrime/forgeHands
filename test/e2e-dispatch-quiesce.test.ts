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

const repo = 'owner/e2e';
const endpoint = '/api/conversations/';
const logger = { error() {} };
const ok = (state: string) => Response.json({ execution_status: state });

async function fixture(t: TestContext, reply: (method: string, path: string) => Response, dry = false) {
  const dir = await mkdtemp(join(tmpdir(), 'forgehands-quiesce-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'jobs.json');
  const config = loadConfig({ FORGE_WEBHOOK_SECRET: 'test-secret-for-e2e-recovery', OPENHANDS_API_URL: 'https://openhands.example',
    OPENHANDS_API_KEY: 'k'.repeat(24), ALLOWED_REPOS: repo,
    LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222', tier: 'free' } }),
    ...(dry ? { DRY_RUN: '1' } : {}) });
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
  const add = (status: JobStatus, number = 5, repository = repo, pull?: number, id?: string) => jobs.add({
    status, created: Date.now(), key: repository + '#' + number + ':ai:ready', label: 'ai:ready', conversation_id: id,
    event: { type: 'issues.labeled', source: 'forgejo', sender: { login: null },
      repository: { full_name: repository, clone_url: null, html_url: null, default_branch: 'main' },
      issue: { number, title: 'fixture', body: '', html_url: null, comments: 0, labels: [] },
      ...(pull === undefined ? {} : { pull_request: { number: pull, head_ref: 'ai/issue-' + number, html_url: null } }) }
  });
  const reload = async () => { const disk = new JobStore(file, logger); await disk.load(); return disk; };
  return { dispatcher, jobs, add, calls, reload };
}

test('drains only owned issue and pull jobs; pauses one shared owned conversation until GET proves inactive', async (t) => {
  const id = 'test/conv';
  const path = endpoint + encodeURIComponent(id);
  const states = ['running', 'running', 'paused'];
  const f = await fixture(t, (method, p) => {
    if (method === 'POST' && p === path + '/pause') return new Response(null, { status: 202 });
    assert.equal(method, 'GET'); assert.equal(p, path);
    return ok(states.shift()!);
  });
  const queued = f.add('queued');
  const retained = f.add('waiting', 5, repo, undefined, id);
  const owned = f.add('running', 5, repo, 27, id);
  const otherRepo = f.add('queued', 5, 'owner/other');
  const otherPull = f.add('queued', 5, repo, 28);
  queued.next_try = Date.now() + 1000;
  retained.waiting_for = [4]; retained.waiting_for_files = [6]; retained.waiting_for_run = true; retained.retry_at = Date.now() + 1000;
  await f.jobs.persist();
  await f.dispatcher.quiesceE2eJobs('OWNER/E2E', [5], [27]);
  assert.deepEqual(f.calls, ['GET ' + path, 'POST ' + path + '/pause', 'GET ' + path, 'GET ' + path]);
  const rows = (await f.reload()).jobs;
  for (const original of [queued, retained, owned]) {
    const row = rows.get(original.id)!;
    assert.equal(row.status, 'deleted'); assert.ok(row.finished); assert.match(row.result ?? '', /^dropped:/);
    for (const key of ['waiting_for', 'waiting_for_files', 'waiting_for_run', 'next_try', 'retry_at']) assert.equal(Object.hasOwn(row, key), false);
  }
  assert.equal(rows.get(otherRepo.id)?.status, 'queued');
  assert.equal(rows.get(otherPull.id)?.status, 'queued');
});

test('inactive and absent jobs do not pause; a pause 404 requires a confirming GET', async (t) => {
  let first = true;
  const f = await fixture(t, (method, path) => {
    if (path === endpoint + 'inactive') return Response.json({ status: 'finished' });
    if (path === endpoint + 'pause404' && method === 'GET' && first) { first = false; return ok('running'); }
    return new Response(null, { status: 404 });
  });
  for (const id of ['inactive', 'absent', 'pause404']) f.add('running', 5, repo, undefined, id);
  await f.dispatcher.quiesceE2eJobs(repo, [5], []);
  assert.deepEqual(f.calls.filter((call) => call.startsWith('POST')), ['POST ' + endpoint + 'pause404/pause']);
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
  const f = await fixture(t, (method) => method === 'POST' ? new Response(null, { status: 502 }) : ok('running'));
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
  const f = await fixture(t, (method) => method === 'POST' ? new Response(null, { status: 202 }) : ok('running'));
  const active = f.add('running', 5, repo, undefined, 'still-running');
  await f.jobs.persist();
  await assert.rejects(f.dispatcher.quiesceE2eJobs(repo, [5], []), /Timed out/);
  assert.equal(f.calls.length, 10);
  assert.equal((await f.reload()).jobs.get(active.id)?.status, 'running');
});

test('shared, unidentified and dry-run jobs fail closed without contacting OpenHands', async (t) => {
  const noCall = () => { throw new Error('unexpected OpenHands request'); };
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
  f.jobs.persist = async () => { throw new Error('storage unavailable'); };
  await assert.rejects(f.dispatcher.quiesceE2eJobs(repo, [5], []), /storage unavailable/);
  assert.equal(active.status, 'waiting'); assert.deepEqual(active.waiting_for, [4]); assert.equal(active.result, undefined);
  assert.equal((await f.reload()).jobs.get(active.id)?.status, 'waiting');
  f.jobs.persist = persist;
  await f.dispatcher.quiesceE2eJobs(repo, [5], []);
  assert.equal((await f.reload()).jobs.get(active.id)?.status, 'deleted');
  assert.deepEqual(f.calls, ['GET ' + endpoint + 'repeat', 'GET ' + endpoint + 'repeat']);
});
