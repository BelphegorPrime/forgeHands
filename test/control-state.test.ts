// @ts-nocheck
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from '../src/store/jobs.ts';
import { applyControl, CONTROL_ACTOR, controlBlocks, controlKey, controlSnapshot } from '../src/agent/control.ts';

const NOW = 1_700_000_000_000;
let dir;
let file;
let jobs;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'control-state-'));
  file = join(dir, 'ledger.json');
  jobs = new JobStore(file, { error() {} });
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

test('control keys distinguish global, repository and exact route scopes', () => {
  assert.equal(controlKey({}), 'global');
  assert.equal(controlKey({ repository: 'Owner/REPO' }), 'repository:owner/repo');
  assert.equal(controlKey({ route: 'Sensitive_Review' }), 'route:Sensitive_Review');
});

test('writes, replaces, reloads and persists latest scoped decisions', async () => {
  const scope = { repository: 'Owner/Repo' };
  await applyControl(jobs, 'pause', scope, 'first reason', NOW);
  const first = jobs.meta.control['repository:owner/repo'];
  assert.deepEqual(first, {
    scope: 'repository:owner/repo',
    action: 'pause',
    since: new Date(NOW).toISOString(),
    actor: CONTROL_ACTOR,
    reason: 'first reason',
  });
  await applyControl(jobs, 'drain', scope, 'second reason', NOW + 1000);
  await applyControl(jobs, 'resume', scope, 'resumed', NOW + 2000);
  assert.deepEqual(jobs.meta.control['repository:owner/repo'], {
    scope: 'repository:owner/repo',
    action: 'resume',
    since: new Date(NOW + 2000).toISOString(),
    actor: CONTROL_ACTOR,
    reason: 'resumed',
  });
  const disk = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(disk.meta.control, jobs.meta.control);
  const loaded = new JobStore(file, { error() {} });
  await loaded.load();
  assert.deepEqual(loaded.meta.control, jobs.meta.control);
});

test('failed persistence restores the previous in-memory state', async () => {
  await applyControl(jobs, 'pause', {}, 'existing', NOW);
  const previous = structuredClone(jobs.meta);
  jobs.persist = async () => {
    throw new Error('write failed');
  };
  await assert.rejects(applyControl(jobs, 'resume', {}, 'new', NOW + 1), /write failed/);
  assert.deepEqual(jobs.meta, previous);
});

test('failed first persistence removes newly created control metadata', async () => {
  jobs.persist = async () => {
    throw new Error('write failed');
  };
  await assert.rejects(applyControl(jobs, 'pause', {}, 'new', NOW), /write failed/);
  assert.deepEqual(jobs.meta, {});
});

function addJob(repository = 'Owner/Repo', label = 'ai:ready', status = 'running', number = 1) {
  return jobs.add({
    key: repository.toLowerCase() + '#' + number + ':' + label,
    label,
    status,
    created: NOW,
    event: { repository: { full_name: repository }, issue: { number } },
  });
}
test('overlapping global drain and repository pause retain independent scoped holds', async () => {
  const job = addJob();
  await applyControl(jobs, 'drain', {}, 'global', NOW);
  await applyControl(jobs, 'pause', { repository: 'OWNER/REPO' }, 'repo', NOW);
  assert.equal(controlBlocks(jobs, job), true);
  await applyControl(jobs, 'resume', { repository: 'owner/repo' }, 'repo resume', NOW + 1);
  assert.equal(controlBlocks(jobs, job), true);
});
test('route scope is exact and repository matching is case-insensitive', async () => {
  const wanted = addJob('Owner/Repo', 'review', 'queued', 2);
  const other = addJob('OWNER/repo', 'Review', 'queued', 3);
  await applyControl(jobs, 'pause', { repository: 'owner/REPO' }, 'repo', NOW);
  assert.equal(controlBlocks(jobs, wanted), true);
  assert.equal(controlBlocks(jobs, other), true);
  await applyControl(jobs, 'resume', { repository: 'owner/repo' }, 'clear', NOW + 1);
  await applyControl(jobs, 'pause', { route: 'review' }, 'route', NOW + 2);
  assert.equal(controlBlocks(jobs, wanted), true);
  assert.equal(controlBlocks(jobs, other), false);
});
test('snapshot distinguishes paused, draining and drained using running jobs only', async () => {
  const running = addJob();
  const queued = addJob('Owner/Repo', 'ai:ready', 'waiting', 4);
  const queued2 = addJob('Owner/Repo', 'ai:ready', 'queued', 5);
  await applyControl(jobs, 'pause', { repository: 'owner/repo' }, 'pause', NOW);
  await applyControl(jobs, 'drain', { route: 'ai:ready' }, 'drain', NOW + 1);
  assert.equal(controlSnapshot(jobs).find((x) => x.scope === 'repository:owner/repo').state, 'paused');
  assert.deepEqual(
    controlSnapshot(jobs).find((x) => x.scope === 'route:ai:ready'),
    {
      scope: 'route:ai:ready',
      state: 'draining',
      active_runs: 1,
      since: new Date(NOW + 1).toISOString(),
      actor: CONTROL_ACTOR,
      reason: 'drain',
    },
  );
  const before = await readFile(file, 'utf8');
  running.status = 'done';
  const drained = controlSnapshot(jobs).find((x) => x.scope === 'route:ai:ready');
  assert.equal(drained.state, 'drained');
  assert.equal(drained.active_runs, 0);
  assert.equal(queued.status, 'waiting');
  assert.equal(queued2.status, 'queued');
  assert.equal(await readFile(file, 'utf8'), before);
});
test('snapshot puts default global first then sorted scopes and reload preserves draining', async () => {
  const job = addJob();
  assert.deepEqual(controlSnapshot(jobs)[0], {
    scope: 'global',
    state: 'running',
    active_runs: 1,
    since: null,
    actor: null,
    reason: null,
  });
  await applyControl(jobs, 'pause', { route: 'z' }, 'z', NOW);
  await applyControl(jobs, 'pause', { repository: 'b/repo' }, 'b', NOW);
  await applyControl(jobs, 'drain', {}, 'global drain', NOW + 1);
  assert.deepEqual(
    controlSnapshot(jobs).map((x) => x.scope),
    ['global', 'repository:b/repo', 'route:z'],
  );
  const loaded = new JobStore(file, { error() {} });
  await loaded.load();
  assert.equal(controlSnapshot(loaded)[0].state, 'draining');
  assert.equal(controlSnapshot(loaded)[0].active_runs, 1);
  assert.equal(controlBlocks(loaded, loaded.list()[0]), true);
});
