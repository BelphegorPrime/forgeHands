// @ts-nocheck
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import {
  activeLimitOverride,
  decodeLimitRecord,
  limitsSnapshot,
  readLimitOverrides,
  writeLimitRecord,
} from '../src/agent/control-limits.ts';
import { JobStore } from '../src/store/jobs.ts';

const NOW = 1_700_000_000_000;
const ACTOR = 'CONTROL_TOKEN';

// Only the fields the snapshot reads are present; the rest of DirectConfig is irrelevant to this state layer.
const config = {
  routes: new Map([
    ['ai:ready', { tier: 'default' }],
    ['ai:review', { tier: 'strong' }],
    ['ai:second', { tier: 'default' }],
  ]),
  maxConcurrent: 4,
  maxConcurrentPerTier: 2,
  maxRunsPerHour: 30,
};

let dir;
let file;
let jobs;
let errors;

function setRecord(overrides, expiresAt = NOW + 60_000) {
  return { action: 'set', overrides, expiresAt, changedAt: NOW, actor: ACTOR, reason: 'synthetic' };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'control-limits-state-'));
  file = join(dir, 'ledger.json');
  errors = [];
  jobs = new JobStore(file, { error: (...args) => errors.push(args.join(' ')) });
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

test('readLimitOverrides accepts the range endpoints and only numeric JSON values', () => {
  assert.deepEqual(readLimitOverrides({ max_concurrent: 1 }, config), { max_concurrent: 1 });
  assert.deepEqual(readLimitOverrides({ max_concurrent: 100 }, config), { max_concurrent: 100 });
  assert.deepEqual(readLimitOverrides({ max_runs_per_hour: 1 }, config), { max_runs_per_hour: 1 });
  assert.deepEqual(readLimitOverrides({ max_runs_per_hour: 10000 }, config), { max_runs_per_hour: 10000 });

  const concurrent = /MAX_CONCURRENT must be an integer between 1 and 100/;
  for (const value of [0, 101, 1.5, '5', true, null, undefined, Number.NaN, Number.POSITIVE_INFINITY])
    assert.throws(() => readLimitOverrides({ max_concurrent: value }, config), concurrent);
  for (const value of [0, 10001, 2.5, '30', false, null])
    assert.throws(
      () => readLimitOverrides({ max_runs_per_hour: value }, config),
      /MAX_RUNS_PER_HOUR must be an integer between 1 and 10000/,
    );
});

test('readLimitOverrides requires a limit and rejects empty or unknown tiers', () => {
  assert.throws(() => readLimitOverrides({}, config), /at least one limit/);
  assert.throws(
    () => readLimitOverrides({ reason: 'only a reason', expires_in_minutes: 5 }, config),
    /at least one limit/,
  );
  const tierError = /MAX_CONCURRENT_PER_TIER must be an integer between 1 and 100/;
  for (const value of [{}, { missing: 3 }, { strong: 0 }, { strong: 1.5 }, { strong: '5' }, [], null])
    assert.throws(() => readLimitOverrides({ max_concurrent_per_tier: value }, config), tierError);
  assert.throws(
    () => readLimitOverrides({ max_concurrent_per_tier: JSON.parse('{"__proto__":3}') }, config),
    tierError,
  );
  assert.throws(
    () => readLimitOverrides({ max_concurrent_per_tier: Object.create({ inherited: 3 }) }, config),
    tierError,
  );
});

test('readLimitOverrides keeps a partial override and exact route tier names', () => {
  assert.deepEqual(readLimitOverrides({ max_concurrent_per_tier: { strong: 7 } }, config), {
    max_concurrent_per_tier: { strong: 7 },
  });
  assert.deepEqual(
    readLimitOverrides({ max_concurrent: 9, max_concurrent_per_tier: { default: 3 }, max_runs_per_hour: 42 }, config),
    { max_concurrent: 9, max_concurrent_per_tier: { default: 3 }, max_runs_per_hour: 42 },
  );
  // reason and expiry belong to the request envelope, not to the limit state.
  assert.deepEqual(readLimitOverrides({ max_concurrent: 8, reason: 'why', expires_in_minutes: 5 }, config), {
    max_concurrent: 8,
  });
});

test('snapshot resolves omitted fields to configured values and replaces only named tiers', async () => {
  await writeLimitRecord(jobs, setRecord({ max_concurrent: 9, max_concurrent_per_tier: { strong: 7 } }), NOW);
  const snapshot = limitsSnapshot(config, jobs, NOW + 1000);
  assert.deepEqual(snapshot.configured, {
    max_concurrent: 4,
    max_concurrent_per_tier: { default: 2, strong: 2 },
    max_runs_per_hour: 30,
  });
  assert.deepEqual(snapshot.effective, {
    max_concurrent: 9,
    max_concurrent_per_tier: { default: 2, strong: 7 },
    max_runs_per_hour: 30,
  });
  assert.equal(snapshot.expires_at, new Date(NOW + 60_000).toISOString());
  assert.equal(activeLimitOverride(jobs, NOW + 1000).overrides.max_concurrent, 9);
});

test('a snapshot at the exact expiry is configured with no expiry, before any cleanup', async () => {
  await writeLimitRecord(jobs, setRecord({ max_concurrent: 9 }), NOW);
  assert.equal(activeLimitOverride(jobs, NOW + 60_000 - 1).action, 'set');
  assert.equal(activeLimitOverride(jobs, NOW + 60_000), null);
  const snapshot = limitsSnapshot(config, jobs, NOW + 60_000);
  assert.deepEqual(snapshot.effective, snapshot.configured);
  assert.equal(snapshot.expires_at, null);
  // The expired record is still in the ledger; only the read resolves it to configured limits.
  assert.equal(jobs.meta.limit_override.action, 'set');
});

test('an unexpired override survives a restart', async () => {
  await writeLimitRecord(jobs, setRecord({ max_runs_per_hour: 99 }), NOW);
  const disk = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(disk.meta.limit_override, setRecord({ max_runs_per_hour: 99 }));

  const loaded = new JobStore(file, { error() {} });
  await loaded.load();
  assert.equal(activeLimitOverride(loaded, NOW + 1000).overrides.max_runs_per_hour, 99);
  assert.equal(limitsSnapshot(config, loaded, NOW + 1000).effective.max_runs_per_hour, 99);
});

test('clear and expire keep the audit record and stop the override', async () => {
  await writeLimitRecord(jobs, setRecord({ max_concurrent: 9 }), NOW);
  const clear = { action: 'clear', changedAt: NOW + 1000, actor: ACTOR, reason: 'cleared' };
  await writeLimitRecord(jobs, clear, NOW + 1000);
  assert.equal(activeLimitOverride(jobs, NOW + 1001), null);
  assert.deepEqual(jobs.meta.limit_override, clear);
  assert.deepEqual(
    limitsSnapshot(config, jobs, NOW + 1001).effective,
    limitsSnapshot(config, jobs, NOW + 1001).configured,
  );

  await writeLimitRecord(jobs, setRecord({ max_concurrent: 9 }), NOW + 2000);
  const expire = { action: 'expire', changedAt: NOW + 61_000, actor: ACTOR, reason: 'synthetic' };
  await writeLimitRecord(jobs, expire, NOW + 61_000);
  assert.equal(activeLimitOverride(jobs, NOW + 61_001), null);
  assert.deepEqual(jobs.meta.limit_override, expire);

  const loaded = new JobStore(file, { error() {} });
  await loaded.load();
  assert.deepEqual(loaded.meta.limit_override, expire);
});

test('a failed write restores the previous override and removes a first one', async () => {
  await writeLimitRecord(jobs, setRecord({ max_concurrent: 9 }), NOW);
  const previous = structuredClone(jobs.meta);
  jobs.write = async () => {
    throw new Error('write failed');
  };
  await assert.rejects(writeLimitRecord(jobs, setRecord({ max_concurrent: 5 }), NOW + 1), /write failed/);
  assert.deepEqual(jobs.meta, previous);

  const fresh = new JobStore(join(dir, 'fresh.json'), { error() {} });
  fresh.write = async () => {
    throw new Error('write failed');
  };
  await assert.rejects(writeLimitRecord(fresh, setRecord({ max_concurrent: 5 }), NOW), /write failed/);
  assert.equal(Object.hasOwn(fresh.meta, 'limit_override'), false);
});

test('an invalid ledger record is dropped and cannot affect the limits', async () => {
  await writeLimitRecord(jobs, setRecord({ max_concurrent: 9 }), NOW);
  const ledger = JSON.parse(await readFile(file, 'utf8'));
  ledger.meta.limit_override = { ...setRecord({ max_concurrent: 9 }), overrides: { max_concurrent: 1000 } };
  await writeFile(file, JSON.stringify(ledger));

  const loaded = new JobStore(file, { error: (...args) => errors.push(args.join(' ')) });
  await loaded.load();
  assert.equal(loaded.meta.limit_override, undefined);
  assert.ok(errors.some((line) => line.includes('limit_override')));
  assert.equal(activeLimitOverride(loaded, NOW + 1000), null);
  assert.deepEqual(
    limitsSnapshot(config, loaded, NOW + 1000).effective,
    limitsSnapshot(config, loaded, NOW + 1000).configured,
  );
});

test('decodeLimitRecord accepts set/clear/expire and rejects malformed records', () => {
  assert.equal(decodeLimitRecord(setRecord({ max_concurrent: 3 })).ok, true);
  assert.equal(decodeLimitRecord({ action: 'clear', changedAt: NOW, actor: ACTOR, reason: 'done' }).ok, true);
  assert.equal(decodeLimitRecord({ action: 'expire', changedAt: NOW, actor: ACTOR, reason: 'done' }).ok, true);

  for (const value of [
    null,
    [],
    { ...setRecord({ max_concurrent: 3 }), action: 'drop' },
    { ...setRecord({ max_concurrent: 3 }), actor: 'human' },
    { ...setRecord({ max_concurrent: 3 }), reason: '  ' },
    { ...setRecord({ max_concurrent: 3 }), changedAt: 1.5 },
    { ...setRecord({ max_concurrent: 3 }), expiresAt: NOW },
    { ...setRecord({ max_concurrent: 3 }), extra: true },
    { ...setRecord({ max_concurrent: 3 }), overrides: {} },
    { ...setRecord({ max_concurrent: 3 }), overrides: { max_concurrent: 0 } },
    { ...setRecord({ max_concurrent: 3 }), overrides: JSON.parse('{"max_concurrent_per_tier":{"__proto__":3}}') },
    { action: 'clear', changedAt: NOW, actor: ACTOR, reason: 'done', extra: true },
  ])
    assert.equal(decodeLimitRecord(value).ok, false);
});
