import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from '../src/store/jobs.ts';
import { ProviderBreaker } from '../src/agent/provider-breaker.ts';
import { PROVIDER_BREAKER_HOLD_MS, PROVIDER_BREAKER_WINDOW_MS } from '../src/agent/provider-breaker.ts';

const dirs: string[] = [];
let dir: string;
let file: string;
let t = 1_700_000_000_000;
let jobs: JobStore;
let breaker: ProviderBreaker;
const quiet = { error() {} };

before(async () => {});
after(async () => { await Promise.all(dirs.map((path) => rm(path, { recursive: true, force: true }))); });
async function fresh(): Promise<void> {
  dir = await mkdtemp(join(tmpdir(), 'provider-breaker-')); dirs.push(dir); file = join(dir, 'jobs.json');
  jobs = new JobStore(file, quiet);
  await jobs.load();
  t = 1_700_000_000_000;
  breaker = new ProviderBreaker(jobs, () => t, quiet);
}
async function failures(tier = 'tier-a'): Promise<void> {
  await breaker.reportFailure(tier, 'conv-1');
  await breaker.reportFailure(tier, 'conv-2');
  await breaker.reportFailure(tier, 'conv-3');
}

test('opens at three distinct conversations inside the window', async () => {
  await fresh(); await failures();
  assert.equal(breaker.snapshot('tier-a').state, 'open');
  assert.equal(jobs.meta.provider_breakers?.['tier-a']?.failures.length, 3);
});
test('a repeated conversation id does not count twice', async () => {
  await fresh();
  assert.equal(await breaker.reportFailure('tier-a', 'conv-1'), false);
  assert.equal(await breaker.reportFailure('tier-a', 'conv-1'), false);
  assert.equal(jobs.meta.provider_breakers?.['tier-a']?.failures.length, 1);
});
test('a duplicate while closed persists expired evidence only once', async () => {
  await fresh();
  await breaker.reportFailure('tier-a', 'expired');
  t += 2;
  await breaker.reportFailure('tier-a', 'recent');
  t += PROVIDER_BREAKER_WINDOW_MS - 1;

  let writes = 0;
  class ObservedStore extends JobStore {
    override persist(now?: number): Promise<void> {
      writes++;
      return super.persist(now);
    }
  }
  const store = new ObservedStore(file, quiet);
  await store.load();
  const b = new ProviderBreaker(store, () => t, quiet);
  const transitions: unknown[] = [];
  b.onTransition((...transition) => transitions.push(transition));

  assert.equal(await b.reportFailure('tier-a', 'recent'), false);
  assert.equal(b.snapshot('tier-a').state, 'closed');
  const reopened = new JobStore(file, quiet);
  await reopened.load();
  assert.deepEqual(reopened.meta.provider_breakers?.['tier-a']?.failures, [
    { conversation: 'recent', at: t - PROVIDER_BREAKER_WINDOW_MS + 1 },
  ]);

  assert.equal(await b.reportFailure('tier-a', 'recent'), false);
  assert.equal(writes, 1);
  assert.deepEqual(transitions, []);
});
test('failures older than ten minutes expire from the window', async () => {
  await fresh();
  await breaker.reportFailure('tier-a', 'old');
  t += PROVIDER_BREAKER_WINDOW_MS + 1;
  await breaker.reportFailure('tier-a', 'new-1');
  await breaker.reportFailure('tier-a', 'new-2');
  assert.equal(breaker.snapshot('tier-a').state, 'closed');
});
test('tiers are independent', async () => {
  await fresh(); await failures('tier-a');
  assert.equal(breaker.snapshot('tier-b').state, 'closed');
});
test('time alone never closes an open breaker', async () => {
  await fresh(); await failures();
  t += 60 * 60_000;
  assert.equal(breaker.snapshot('tier-a').state, 'half_open');
});
test('snapshot is a pure read', async () => {
  await fresh(); await breaker.reportFailure('tier-a', 'conv-1'); await jobs.persist(t);
  const disk = await readFile(file, 'utf8'); const meta = structuredClone(jobs.meta);
  breaker.snapshot('tier-a');
  assert.equal(await readFile(file, 'utf8'), disk);
  assert.deepEqual(JSON.parse(JSON.stringify(jobs.meta)), JSON.parse(JSON.stringify(meta)));
});
test('a failure while open or half open reports held and records nothing', async () => {
  await fresh(); await failures();
  assert.equal(await breaker.reportFailure('tier-a', 'held-open'), true);
  t += PROVIDER_BREAKER_HOLD_MS;
  await breaker.advance();
  assert.equal(await breaker.reportFailure('tier-a', 'held-half'), true);
  assert.equal(jobs.meta.provider_breakers?.['tier-a']?.failures.length, 3);
});
test('a held failure prunes expired entries even when the state stays open', async () => {
  await fresh();
  await breaker.reportFailure('tier-a', 'first');
  t += 2;
  await breaker.reportFailure('tier-a', 'second');
  await breaker.reportFailure('tier-a', 'third');
  t += PROVIDER_BREAKER_WINDOW_MS - 1;

  let writes = 0;
  let fail = true;
  class ObservedStore extends JobStore {
    override persist(now?: number): Promise<void> {
      writes++;
      return fail ? Promise.reject(new Error('disk')) : super.persist(now);
    }
  }
  const store = new ObservedStore(file, quiet);
  await store.load();
  const b = new ProviderBreaker(store, () => t, quiet);
  let emitted = 0;
  b.onTransition(() => { emitted++; });
  const unpruned = structuredClone(store.meta.provider_breakers?.['tier-a']);
  const disk = await readFile(file, 'utf8');

  assert.equal(await b.reportFailure('tier-a', 'held'), false);
  assert.deepEqual(store.meta.provider_breakers?.['tier-a'], unpruned);
  assert.equal(await readFile(file, 'utf8'), disk);

  fail = false;
  assert.equal(await b.reportFailure('tier-a', 'held'), true);
  assert.equal(store.meta.provider_breakers?.['tier-a']?.state, 'open');
  const reloaded = new JobStore(file, quiet);
  await reloaded.load();
  assert.deepEqual(reloaded.meta.provider_breakers?.['tier-a']?.failures.map((entry) => entry.conversation), [
    'second', 'third',
  ]);

  assert.equal(await b.reportFailure('tier-a', 'held'), true);
  assert.equal(writes, 2);
  assert.equal(emitted, 0);
});
test('advance persists open to half_open once and emits it once', async () => {
  await fresh(); await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  let count = 0;
  breaker.onTransition((from, to) => { assert.equal(from, 'open'); assert.equal(to, 'half_open'); count++; });
  await breaker.advance(); await breaker.advance();
  assert.equal(count, 1);
});
test('advance skips invalid persisted tier keys without writing or emitting', async () => {
  await fresh();
  await breaker.reportFailure('valid-tier', 'seed');
  const ledger = JSON.parse(await readFile(file, 'utf8'));
  ledger.meta.provider_breakers['bad\ntier'] = {
    state: 'open', opened_at: t - 1, retry_at: t - 1, trial: null, failures: [],
  };
  await writeFile(file, JSON.stringify(ledger, null, 2));

  let writes = 0;
  class ObservedStore extends JobStore {
    override persist(now?: number): Promise<void> {
      writes++;
      return super.persist(now);
    }
  }
  const store = new ObservedStore(file, quiet);
  await store.load();
  const b = new ProviderBreaker(store, () => t, quiet);
  const transitions: unknown[] = [];
  b.onTransition((...transition) => transitions.push(transition));
  const disk = await readFile(file, 'utf8');

  await b.advance();

  assert.equal(writes, 0);
  assert.equal(await readFile(file, 'utf8'), disk);
  assert.equal(store.meta.provider_breakers?.['bad\ntier']?.state, 'open');
  assert.deepEqual(transitions, []);
});
test('a failed ledger write rolls back and emits nothing', async () => {
  await fresh();
  // Force persistence failure to exercise rollback without altering the real ledger implementation.
  class FailingStore extends JobStore { override persist(): Promise<void> { return Promise.reject(new Error('disk')); } }
  const failing = new FailingStore(file, quiet); await failing.load();
  const b = new ProviderBreaker(failing, () => t, quiet);
  let emitted = false; b.onTransition(() => { emitted = true; });
  assert.equal(await b.reportFailure('tier-a', 'conv'), false);
  assert.equal(failing.meta.provider_breakers, undefined);
  assert.equal(emitted, false);
});
test('a failure after the hold is not reported as held if the ledger write rolls back', async () => {
  await fresh();
  await failures();
  const disk = await readFile(file, 'utf8');
  const before = structuredClone(jobs.meta.provider_breakers?.['tier-a']);
  assert.equal(before?.state, 'open');

  class FailingStore extends JobStore {
    override persist(): Promise<void> {
      return Promise.reject(new Error('disk'));
    }
  }
  const failing = new FailingStore(file, quiet);
  await failing.load();
  const b = new ProviderBreaker(failing, () => t, quiet);
  const transitions: unknown[] = [];
  b.onTransition((...transition) => transitions.push(transition));
  t += PROVIDER_BREAKER_HOLD_MS;

  assert.equal(await b.reportFailure('tier-a', 'conv-4'), false);
  assert.deepEqual(failing.meta.provider_breakers?.['tier-a'], before);
  assert.equal(await readFile(file, 'utf8'), disk);
  assert.deepEqual(transitions, []);
});
test('listener order for committed transitions', async () => {
  await fresh(); const order: number[] = [];
  breaker.onTransition(() => order.push(1)); breaker.onTransition(() => order.push(2));
  await failures(); assert.deepEqual(order, [1, 2]);
});
test('a throwing listener does not stop the next one', async () => {
  await fresh(); await breaker.reportFailure('tier-a', 'conv-1'); await breaker.reportFailure('tier-a', 'conv-2'); let called = false;
  breaker.onTransition(() => { throw new Error('listener'); }); breaker.onTransition(() => { called = true; });
  await breaker.reportFailure('tier-a', 'conv-3'); assert.equal(called, true);
});
test('tier __proto__ is treated as an ordinary tier', async () => {
  await fresh(); await failures('__proto__');
  assert.equal(breaker.snapshot('__proto__').state, 'open');
});
