import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from '../src/store/jobs.ts';

let dir: string;
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

test('priority setters normalize keys and logins, and report only mutations', () => {
  const store = new JobStore('unused');
  assert.equal(store.setPrioritySetter('Owner/Repo#12', 'P1', 'Alice'), true);
  assert.equal(store.setPrioritySetter('owner/repo#12', 'p1', 'alice'), false);
  assert.deepEqual(store.prioritySetters.get('owner/repo#12'), { p1: 'alice' });
  assert.equal(store.setPrioritySetter('owner/repo#12', '__proto__', ''), true);
  assert.equal(Object.hasOwn(store.prioritySetters.get('owner/repo#12')!, '__proto__'), true);
  assert.equal(store.setPrioritySetter('owner/repo#12', '@control', '@control'), true);
  assert.equal(store.clearPrioritySetter('Owner/Repo#12', 'P1'), true);
  assert.equal(store.clearPrioritySetter('owner/repo#12', 'missing'), false);
  assert.equal(store.clearPrioritySetter('owner/repo#12', '__proto__'), true);
  assert.equal(store.clearPrioritySetter('owner/repo#12', '@control'), true);
  assert.equal(store.prioritySetters.has('owner/repo#12'), false);
});

test('the setter map survives a restart', async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-priority-'));
  const file = join(dir, 'jobs.json');
  const store = new JobStore(file);
  store.setPrioritySetter('Owner/Repo#12', 'P1', 'Alice');
  store.setPrioritySetter('Owner/Repo#12', '__proto__', '');
  store.setPrioritySetter('Owner/Repo#12', 'P2', '@control');
  await store.persist();
  const restarted = new JobStore(file);
  await restarted.load();
  assert.deepEqual(restarted.prioritySetters.get('owner/repo#12'), { p1: 'alice', ['__proto__']: '', p2: '@control' });
});

test('loading without priority setters leaves an empty map', async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-priority-'));
  const file = join(dir, 'jobs.json');
  await writeFile(file, JSON.stringify({ version: 2, jobs: [] }));
  const store = new JobStore(file);
  await store.load();
  assert.equal(store.prioritySetters.size, 0);
});

test('malformed setter entries are logged and valid entries are retained', async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-priority-'));
  const file = join(dir, 'jobs.json');
  await writeFile(file, JSON.stringify({ version: 2, jobs: [], priority_setters: {
    'owner/repo#1': { 'ai:priority': 'marcel' },
    'owner/repo#2': { 'ai:priority': 3 },
    'owner/repo#3': ['marcel'],
    'owner/repo#4': { good: 'alice', bad: null }
  } }));
  const lines: string[] = [];
  const store = new JobStore(file, { error: (...args: unknown[]) => { lines.push(args.join(' ')); } });
  await store.load();
  assert.deepEqual([...store.prioritySetters], [['owner/repo#1', { 'ai:priority': 'marcel' }]]);
  assert.deepEqual(lines, ['ledger: dropped an invalid entry of priority_setters (owner/repo#2)', 'ledger: dropped an invalid entry of priority_setters (owner/repo#3)', 'ledger: dropped an invalid entry of priority_setters (owner/repo#4)']);
});
