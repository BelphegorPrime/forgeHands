// @ts-nocheck
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from '../src/store/jobs.ts';
import { applyControl, CONTROL_ACTOR, controlKey } from '../src/agent/control.ts';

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
  assert.deepEqual(first, { scope: 'repository:owner/repo', action: 'pause', since: new Date(NOW).toISOString(), actor: CONTROL_ACTOR, reason: 'first reason' });
  await applyControl(jobs, 'drain', scope, 'second reason', NOW + 1000);
  await applyControl(jobs, 'resume', scope, 'resumed', NOW + 2000);
  assert.deepEqual(jobs.meta.control['repository:owner/repo'], { scope: 'repository:owner/repo', action: 'resume', since: new Date(NOW + 2000).toISOString(), actor: CONTROL_ACTOR, reason: 'resumed' });
  const disk = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(disk.meta.control, jobs.meta.control);
  const loaded = new JobStore(file, { error() {} });
  await loaded.load();
  assert.deepEqual(loaded.meta.control, jobs.meta.control);
});

test('failed persistence restores the previous in-memory state', async () => {
  await applyControl(jobs, 'pause', {}, 'existing', NOW);
  const previous = structuredClone(jobs.meta);
  jobs.persist = async () => { throw new Error('write failed'); };
  await assert.rejects(applyControl(jobs, 'resume', {}, 'new', NOW + 1), /write failed/);
  assert.deepEqual(jobs.meta, previous);
});

test('failed first persistence removes newly created control metadata', async () => {
  jobs.persist = async () => { throw new Error('write failed'); };
  await assert.rejects(applyControl(jobs, 'pause', {}, 'new', NOW), /write failed/);
  assert.deepEqual(jobs.meta, {});
});
