import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore, LEDGER_VERSION } from '../src/store/jobs.ts';
import { ProviderBreaker } from '../src/agent/provider-breaker.ts';
import {
  PROVIDER_BREAKER_HOLD_MS,
  PROVIDER_BREAKER_TRIAL_MS,
  PROVIDER_BREAKER_WINDOW_MS,
} from '../src/agent/provider-breaker.ts';

const dirs: string[] = [];
let dir: string;
let file: string;
let t = 1_700_000_000_000;
let jobs: JobStore;
let breaker: ProviderBreaker;
const quiet = { error() {} };

class CountedJobStore extends JobStore {
  persistCalls = 0;
  override write(now: number): Promise<void> {
    this.persistCalls++;
    return super.write(now);
  }
}

before(async () => {});
after(async () => {
  await Promise.all(dirs.map((path) => rm(path, { recursive: true, force: true })));
});
async function fresh(): Promise<void> {
  dir = await mkdtemp(join(tmpdir(), 'provider-breaker-'));
  dirs.push(dir);
  file = join(dir, 'jobs.json');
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
  await fresh();
  await failures();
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
    override write(now: number): Promise<void> {
      writes++;
      return super.write(now);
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
  await fresh();
  await failures('tier-a');
  assert.equal(breaker.snapshot('tier-b').state, 'closed');
});
test('time alone never closes an open breaker', async () => {
  await fresh();
  await failures();
  t += 60 * 60_000;
  assert.equal(breaker.snapshot('tier-a').state, 'half_open');
});
test('snapshot is a pure read', async () => {
  await fresh();
  await breaker.reportFailure('tier-a', 'conv-1');
  await jobs.persist(t);
  const disk = await readFile(file, 'utf8');
  const meta = structuredClone(jobs.meta);
  breaker.snapshot('tier-a');
  assert.equal(await readFile(file, 'utf8'), disk);
  assert.deepEqual(JSON.parse(JSON.stringify(jobs.meta)), JSON.parse(JSON.stringify(meta)));
});
test('a failure while open or half open reports held and records nothing', async () => {
  await fresh();
  await failures();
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
    override write(now: number): Promise<void> {
      writes++;
      return fail ? Promise.reject(new Error('disk')) : super.write(now);
    }
  }
  const store = new ObservedStore(file, quiet);
  await store.load();
  const b = new ProviderBreaker(store, () => t, quiet);
  let emitted = 0;
  b.onTransition(() => {
    emitted++;
  });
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
  assert.deepEqual(
    reloaded.meta.provider_breakers?.['tier-a']?.failures.map((entry) => entry.conversation),
    ['second', 'third'],
  );

  assert.equal(await b.reportFailure('tier-a', 'held'), true);
  assert.equal(writes, 2);
  assert.equal(emitted, 0);
});
test('advance persists open to half_open once and emits it once', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  let count = 0;
  breaker.onTransition((from, to) => {
    assert.equal(from, 'open');
    assert.equal(to, 'half_open');
    count++;
  });
  await breaker.advance();
  await breaker.advance();
  assert.equal(count, 1);
});
test('advance skips invalid persisted tier keys without writing or emitting', async () => {
  await fresh();
  await breaker.reportFailure('valid-tier', 'seed');
  const ledger = JSON.parse(await readFile(file, 'utf8'));
  ledger.meta.provider_breakers['bad\ntier'] = {
    state: 'open',
    opened_at: t - 1,
    retry_at: t - 1,
    trial: null,
    failures: [],
  };
  await writeFile(file, JSON.stringify(ledger, null, 2));

  let writes = 0;
  class ObservedStore extends JobStore {
    override write(now: number): Promise<void> {
      writes++;
      return super.write(now);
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
  class FailingStore extends JobStore {
    override write(): Promise<void> {
      return Promise.reject(new Error('disk'));
    }
  }
  const failing = new FailingStore(file, quiet);
  await failing.load();
  const b = new ProviderBreaker(failing, () => t, quiet);
  let emitted = false;
  b.onTransition(() => {
    emitted = true;
  });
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
    override write(): Promise<void> {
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
  await fresh();
  const order: number[] = [];
  breaker.onTransition(() => order.push(1));
  breaker.onTransition(() => order.push(2));
  await failures();
  assert.deepEqual(order, [1, 2]);
});
test('a throwing listener does not stop the next one', async () => {
  await fresh();
  await breaker.reportFailure('tier-a', 'conv-1');
  await breaker.reportFailure('tier-a', 'conv-2');
  let called = false;
  breaker.onTransition(() => {
    throw new Error('listener');
  });
  breaker.onTransition(() => {
    called = true;
  });
  await breaker.reportFailure('tier-a', 'conv-3');
  assert.equal(called, true);
});
test('tier __proto__ is treated as an ordinary tier', async () => {
  await fresh();
  await failures('__proto__');
  assert.equal(breaker.snapshot('__proto__').state, 'open');
});
test('a claimed trial is the only start admitted after the hold', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  assert.equal(await breaker.claim('tier-a', 'owner-2'), 'held');
});
test('concurrent claims give one trial and the rest held', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  const results = await Promise.all([
    breaker.claim('tier-a', 'owner-1'),
    breaker.claim('tier-a', 'owner-2'),
    breaker.claim('tier-a', 'owner-3'),
  ]);
  const trials = results.filter((r) => r === 'trial').length;
  const held = results.filter((r) => r === 'held').length;
  assert.equal(trials, 1);
  assert.equal(held, 2);
});
test('an invalid tier claim is admitted normally without writing', async () => {
  await fresh();
  const store = new CountedJobStore(file, quiet);
  await store.load();
  const b = new ProviderBreaker(store, () => t, quiet);

  assert.equal(await b.claim('', 'owner'), 'normal');
  assert.equal(store.persistCalls, 0);
  assert.equal(store.meta.provider_breakers, undefined);
});
test('a closed claim does not persist normalization of expired failures', async () => {
  await fresh();
  await breaker.reportFailure('tier-a', 'expired');
  t += PROVIDER_BREAKER_WINDOW_MS + 1;
  const store = new CountedJobStore(file, quiet);
  await store.load();
  const b = new ProviderBreaker(store, () => t, quiet);
  const disk = await readFile(file, 'utf8');

  assert.equal(await b.claim('tier-a', 'owner'), 'normal');
  assert.equal(store.persistCalls, 0);
  assert.equal(await readFile(file, 'utf8'), disk);
  assert.deepEqual(store.meta.provider_breakers?.['tier-a']?.failures, [
    { conversation: 'expired', at: t - PROVIDER_BREAKER_WINDOW_MS - 1 },
  ]);
});
test('rejected lifecycle calls do not persist or emit hold-boundary normalization', async () => {
  const rejectedCalls: [string, (b: ProviderBreaker) => Promise<void>][] = [
    ['confirm', (b) => b.confirm('tier-a', 'wrong-owner', 'conv')],
    ['abandon', (b) => b.abandon('tier-a', 'wrong-owner')],
    ['settle', (b) => b.settle('tier-a', 'wrong-conversation', true)],
  ];

  for (const [name, reject] of rejectedCalls) {
    await fresh();
    await failures();
    t += PROVIDER_BREAKER_HOLD_MS;
    const store = new CountedJobStore(file, quiet);
    await store.load();
    const b = new ProviderBreaker(store, () => t, quiet);
    const transitions: unknown[] = [];
    b.onTransition((...transition) => transitions.push(transition));
    const disk = await readFile(file, 'utf8');

    await reject(b);

    assert.equal(store.persistCalls, 0, `${name} persisted a rejected normalization`);
    assert.equal(await readFile(file, 'utf8'), disk, `${name} changed the ledger`);
    assert.equal(store.meta.provider_breakers?.['tier-a']?.state, 'open');
    assert.deepEqual(transitions, [], `${name} emitted an uncommitted transition`);
  }
});
test('claim before the hold ends is held', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS - 1;
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'held');
});
test('confirm binds the trial to the created conversation', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  await breaker.confirm('tier-a', 'owner-1', 'conv-trial');
  assert.equal(breaker.snapshot('tier-a').trial_until, t + PROVIDER_BREAKER_TRIAL_MS);
});
test('confirm from a different owner is ignored', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  await breaker.confirm('tier-a', 'owner-2', 'conv-trial');
  assert.equal(jobs.meta.provider_breakers?.['tier-a']?.trial?.conversation, null);
});
test('abandon releases an unconfirmed claim without counting a failure', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  await breaker.abandon('tier-a', 'owner-1');
  // Another owner may claim at once.
  assert.equal(await breaker.claim('tier-a', 'owner-2'), 'trial');
  assert.equal(jobs.meta.provider_breakers?.['tier-a']?.failures.length, 3);
});
test('abandon does not release a confirmed trial', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  await breaker.confirm('tier-a', 'owner-1', 'conv-trial');
  await breaker.abandon('tier-a', 'owner-1');
  assert.equal(jobs.meta.provider_breakers?.['tier-a']?.trial?.conversation, 'conv-trial');
});
test('only the confirmed trial conversation settles it', async () => {
  // Wrong conversation while half open leaves state half_open.
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  await breaker.confirm('tier-a', 'owner-1', 'conv-trial');
  await breaker.settle('tier-a', 'other-conv', true);
  assert.equal(breaker.snapshot('tier-a').state, 'half_open');

  // Unconfirmed trial: abandon then settle old conversation leaves state half_open.
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  await breaker.abandon('tier-a', 'owner-1');
  assert.equal(await breaker.claim('tier-a', 'owner-2'), 'trial');
  await breaker.settle('tier-a', 'conv-trial', true);
  assert.equal(breaker.snapshot('tier-a').state, 'half_open');
});
test('a successful matching settle closes the breaker and clears the window', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  await breaker.confirm('tier-a', 'owner-1', 'conv-trial');
  await breaker.settle('tier-a', 'conv-trial', true);
  assert.equal(breaker.snapshot('tier-a').state, 'closed');
  assert.equal(jobs.meta.provider_breakers?.['tier-a']?.failures.length, 0);
  // Two new failures do not reopen a closed breaker.
  assert.equal(await breaker.reportFailure('tier-a', 'conv-1'), false);
  assert.equal(await breaker.reportFailure('tier-a', 'conv-2'), false);
  assert.equal(breaker.snapshot('tier-a').state, 'closed');
});
test('a failed settle or reportFailure of the trial reopens with a fresh hold', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  await breaker.confirm('tier-a', 'owner-1', 'conv-trial');
  await breaker.settle('tier-a', 'conv-trial', false);
  assert.equal(breaker.snapshot('tier-a').state, 'open');
  assert.equal(breaker.snapshot('tier-a').retry_at, t + PROVIDER_BREAKER_HOLD_MS);

  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  await breaker.confirm('tier-a', 'owner-1', 'conv-trial');
  assert.equal(await breaker.reportFailure('tier-a', 'conv-trial'), true);
  assert.equal(breaker.snapshot('tier-a').state, 'open');
});
test('an expired trial reopens at the exact deadline through projection and committing paths', async () => {
  const startTrial = async (): Promise<void> => {
    await fresh();
    await failures();
    t += PROVIDER_BREAKER_HOLD_MS;
    assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  };

  await startTrial();
  t += PROVIDER_BREAKER_TRIAL_MS;
  const disk = await readFile(file, 'utf8');
  const projected = breaker.snapshot('tier-a');
  assert.equal(projected.state, 'open');
  assert.equal(projected.retry_at, t + PROVIDER_BREAKER_HOLD_MS);
  assert.equal(breaker.canStart('tier-a'), false);
  assert.equal(await readFile(file, 'utf8'), disk);
  assert.equal(jobs.meta.provider_breakers?.['tier-a']?.state, 'half_open');

  const commits: [string, (b: ProviderBreaker) => Promise<unknown>][] = [
    ['claim', (b) => b.claim('tier-a', 'owner-2')],
    ['advance', (b) => b.advance()],
    ['reportFailure', (b) => b.reportFailure('tier-a', 'other-conversation')],
  ];
  for (const [name, commit] of commits) {
    await startTrial();
    t += PROVIDER_BREAKER_TRIAL_MS;
    const transitions: [string, string, string][] = [];
    breaker.onTransition((from, to, tier) => transitions.push([tier, from, to]));

    await commit(breaker);

    assert.equal(breaker.snapshot('tier-a').state, 'open', `${name} did not commit expiry`);
    assert.equal(breaker.snapshot('tier-a').retry_at, t + PROVIDER_BREAKER_HOLD_MS);
    assert.deepEqual(transitions, [['tier-a', 'half_open', 'open']], `${name} emitted the transition incorrectly`);
  }
});
test('a duplicate settle after close changes nothing and emits nothing', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  await breaker.confirm('tier-a', 'owner-1', 'conv-trial');
  await breaker.settle('tier-a', 'conv-trial', true);
  let emitted = 0;
  breaker.onTransition(() => {
    emitted++;
  });
  await breaker.settle('tier-a', 'conv-trial', true);
  assert.equal(emitted, 0);
  assert.equal(breaker.snapshot('tier-a').state, 'closed');
});
test('transitions are emitted in order open, half_open, closed', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  const transitions: [string, string, string][] = [];
  breaker.onTransition((from, to, tier) => transitions.push([tier, from, to]));
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  await breaker.confirm('tier-a', 'owner-1', 'conv-trial');
  await breaker.settle('tier-a', 'conv-trial', true);
  assert.equal(transitions.length, 2);
  assert.deepEqual(transitions[0], ['tier-a', 'open', 'half_open']);
  assert.deepEqual(transitions[1], ['tier-a', 'half_open', 'closed']);
});
test('a failed ledger write on claim returns held and leaves no trial', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  class FailingStore extends JobStore {
    override write(): Promise<void> {
      return Promise.reject(new Error('disk'));
    }
  }
  const failing = new FailingStore(file, quiet);
  await failing.load();
  const b = new ProviderBreaker(failing, () => t, quiet);
  assert.equal(await b.claim('tier-a', 'owner-1'), 'held');
  assert.equal(failing.meta.provider_breakers?.['tier-a']?.trial, null);
});

async function persistAndReopen(): Promise<{ jobs: JobStore; breaker: ProviderBreaker }> {
  await jobs.persist(t);
  const reopened = new JobStore(file, quiet);
  await reopened.load();
  const b = new ProviderBreaker(reopened, () => t, quiet);
  return { jobs: reopened, breaker: b };
}

test('an open hold survives a restart', async () => {
  await fresh();
  await failures();
  const snap = breaker.snapshot('tier-a');
  assert.equal(snap.state, 'open');
  assert.equal(snap.retry_at, t + PROVIDER_BREAKER_HOLD_MS);
  const { breaker: b } = await persistAndReopen();
  assert.deepEqual(b.snapshot('tier-a'), snap);
  assert.equal(b.canStart('tier-a'), false);
  assert.equal(await b.claim('tier-a', 'owner-1'), 'held');
  t += PROVIDER_BREAKER_HOLD_MS + 1;
  assert.equal(b.canStart('tier-a'), true);
});

test('a claimed unconfirmed trial survives a restart and only its owner resumes it', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  const { breaker: b } = await persistAndReopen();
  const snap = b.snapshot('tier-a');
  assert.equal(snap.state, 'half_open');
  assert.equal(snap.trial_until, t + PROVIDER_BREAKER_TRIAL_MS);
  assert.equal(await b.claim('tier-a', 'owner-2'), 'held');
  assert.equal(await b.claim('tier-a', 'owner-1'), 'trial');
  assert.equal(b.snapshot('tier-a').state, 'half_open');
});

test('a confirmed trial survives a restart and only its conversation settles it', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  await breaker.confirm('tier-a', 'owner-1', 'conv-trial');
  const { breaker: b } = await persistAndReopen();
  const snap = b.snapshot('tier-a');
  assert.equal(snap.state, 'half_open');
  assert.equal(snap.trial_until, t + PROVIDER_BREAKER_TRIAL_MS);
  await b.settle('tier-a', 'other-conv', true);
  assert.equal(b.snapshot('tier-a').state, 'half_open');
  await b.settle('tier-a', 'conv-trial', true);
  assert.equal(b.snapshot('tier-a').state, 'closed');
});

test('a trial that timed out during downtime reopens with a fresh hold on advance', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  await breaker.confirm('tier-a', 'owner-1', 'conv-trial');
  t += PROVIDER_BREAKER_TRIAL_MS + 1;
  const { breaker: b } = await persistAndReopen();
  const transitions: [string, string, string][] = [];
  b.onTransition((from, to, tier) => transitions.push([tier, from, to]));

  await b.advance();
  assert.equal(b.snapshot('tier-a').state, 'open');
  assert.equal(b.snapshot('tier-a').retry_at, t + PROVIDER_BREAKER_HOLD_MS);
  assert.deepEqual(transitions, [['tier-a', 'half_open', 'open']]);

  const persisted = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(persisted.meta.provider_breakers['tier-a'].state, 'open');
  assert.equal(persisted.meta.provider_breakers['tier-a'].retry_at, t + PROVIDER_BREAKER_HOLD_MS);
  assert.equal(persisted.meta.provider_breakers['tier-a'].trial, null);
  const reloaded = new JobStore(file, quiet);
  await reloaded.load();
  assert.equal(reloaded.meta.provider_breakers?.['tier-a']?.state, 'open');
  assert.equal(reloaded.meta.provider_breakers?.['tier-a']?.retry_at, t + PROVIDER_BREAKER_HOLD_MS);
  assert.equal(reloaded.meta.provider_breakers?.['tier-a']?.trial, null);
});

test('the failure window survives a restart', async () => {
  await fresh();
  assert.equal(await breaker.reportFailure('tier-a', 'conv-1'), false);
  assert.equal(await breaker.reportFailure('tier-a', 'conv-2'), false);
  assert.equal(breaker.snapshot('tier-a').state, 'closed');
  const { breaker: b } = await persistAndReopen();
  assert.equal(b.snapshot('tier-a').state, 'closed');
  assert.equal(await b.reportFailure('tier-a', 'conv-3'), true);
  assert.equal(b.snapshot('tier-a').state, 'open');
});

test('a closed breaker after a successful trial stays closed after a restart with an empty window', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  assert.equal(await breaker.claim('tier-a', 'owner-1'), 'trial');
  await breaker.confirm('tier-a', 'owner-1', 'conv-trial');
  await breaker.settle('tier-a', 'conv-trial', true);
  assert.equal(breaker.snapshot('tier-a').state, 'closed');
  const { jobs, breaker: b } = await persistAndReopen();
  const snap = b.snapshot('tier-a');
  assert.equal(snap.state, 'closed');
  assert.equal(b.snapshot('tier-a').retry_at, null);
  assert.deepEqual(jobs.meta.provider_breakers?.['tier-a']?.failures, []);
  assert.equal(b.canStart('tier-a'), true);
});

test('only a successful confirmed recovery persists a close timestamp for its tier', async () => {
  await fresh();
  assert.equal(breaker.recoveryClosedAt('tier-a'), null);
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  await breaker.claim('tier-a', 'owner-1');
  await breaker.confirm('tier-a', 'owner-1', 'conv-first');
  await breaker.settle('tier-a', 'conv-other', true);
  assert.equal(breaker.recoveryClosedAt('tier-a'), null);
  await breaker.settle('tier-a', 'conv-first', false);
  assert.equal(breaker.recoveryClosedAt('tier-a'), null);
  t += PROVIDER_BREAKER_HOLD_MS;
  await breaker.claim('tier-a', 'owner-2');
  await breaker.confirm('tier-a', 'owner-2', 'conv-success');
  await breaker.settle('tier-a', 'conv-success', true);
  const closedAt = t;
  assert.equal(breaker.recoveryClosedAt('tier-a'), closedAt);
  assert.equal(breaker.recoveryClosedAt('tier-b'), null);

  // The successful settlement itself must be durable: do not call persist() before reopening.
  const reopened = new JobStore(file, quiet);
  await reopened.load();
  const next = new ProviderBreaker(reopened, () => t, quiet);
  t++;
  assert.equal(next.recoveryClosedAt('tier-a'), closedAt);
  await next.settle('tier-a', 'conv-success', true);
  assert.equal(next.recoveryClosedAt('tier-a'), closedAt);

  await next.reportFailure('tier-a', 'new-1');
  await next.reportFailure('tier-a', 'new-2');
  await next.reportFailure('tier-a', 'new-3');
  assert.equal(next.snapshot('tier-a').state, 'open');
  assert.equal(next.recoveryClosedAt('tier-a'), null);
});

test('legacy or invalid close evidence does not authorize recovery or change admission', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  await breaker.claim('tier-a', 'owner-1');
  await breaker.confirm('tier-a', 'owner-1', 'conv-trial');
  await breaker.settle('tier-a', 'conv-trial', true);
  for (const invalid of [undefined, -1, 0.1, t + 1, 'not a timestamp']) {
    await jobs.commitMeta('provider_breakers', (records) => {
      Object.assign(records!['tier-a']!, { recovered_at: invalid });
      return records!;
    }, t);
    const reopened = new JobStore(file, quiet);
    await reopened.load();
    const next = new ProviderBreaker(reopened, () => t, quiet);
    assert.equal(next.recoveryClosedAt('tier-a'), null);
    assert.equal(next.canStart('tier-a'), true);
  }
});

test('no transition is emitted by loading the ledger or by snapshot', async () => {
  await fresh();
  await failures();
  await jobs.persist(t);
  const reopened = new JobStore(file, quiet);
  const b = new ProviderBreaker(reopened, () => t, quiet);
  const transitions: unknown[] = [];
  b.onTransition(() => transitions.push(1));
  await reopened.load();
  assert.deepEqual(transitions, []);
  b.snapshot('tier-a');
  assert.deepEqual(transitions, []);
});

test('corrupt tier records do not reset healthy siblings', async () => {
  const good = {
    state: 'open',
    opened_at: t - 1000,
    retry_at: t + PROVIDER_BREAKER_HOLD_MS,
    trial: null,
    failures: [
      { conversation: 'conv-1', at: t - 2000 },
      { conversation: 'conv-2', at: t - 1000 },
      { conversation: 'conv-3', at: t - 500 },
    ],
  };
  const ledger = {
    version: 2,
    jobs: [],
    meta: {
      digest_sent: '2023-11-14',
      provider_breakers: {
        good,
        'bad-state': { ...good, state: 'bogus' },
        'bad-failures': { ...good, failures: 'x' },
        ['__proto__']: good,
      },
    },
  };
  await writeFile(file, JSON.stringify(ledger));
  const store = new JobStore(file, quiet);
  await store.load();
  const b = new ProviderBreaker(store, () => t, quiet);
  const goodSnap = b.snapshot('good');
  assert.equal(goodSnap.state, 'open');
  assert.equal(goodSnap.retry_at, t + PROVIDER_BREAKER_HOLD_MS);
  assert.equal(b.snapshot('bad-state').state, 'closed');
  assert.equal(b.snapshot('bad-failures').state, 'closed');
  assert.equal(Object.hasOwn(store.meta.provider_breakers!, '__proto__'), true);
  assert.equal(store.meta.provider_breakers!['__proto__'].state, 'open');
  assert.deepEqual(Object.keys(store.meta.provider_breakers!), ['good', '__proto__']);
  assert.equal(await b.reportFailure('good', 'conv-4'), true);
  assert.equal(b.snapshot('good').state, 'open');
  // While open, reportFailure records nothing: the window stays as loaded.
  await store.persist(t);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(Object.hasOwn(saved.meta.provider_breakers!, '__proto__'), true);
  assert.equal(saved.meta.provider_breakers!['__proto__'].state, 'open');
  assert.deepEqual(Object.keys(saved.meta.provider_breakers!), ['good', '__proto__']);
  assert.deepEqual(
    saved.meta.provider_breakers!.good.failures.map((e: { conversation: string }) => e.conversation),
    ['conv-1', 'conv-2', 'conv-3'],
  );
  assert.equal(saved.meta.digest_sent, '2023-11-14');
  assert.equal(saved.version, LEDGER_VERSION);
  const reloaded = new JobStore(file, quiet);
  await reloaded.load();
  assert.equal(Object.hasOwn(reloaded.meta.provider_breakers!, '__proto__'), true);
  assert.equal(reloaded.meta.provider_breakers!['__proto__'].state, 'open');
});

test('an old ledger without provider_breakers loads and keeps unrelated data', async () => {
  const ledger = {
    version: 2,
    jobs: [
      {
        id: 'job-1',
        key: 'owner/hello#1:ai:ready',
        label: 'ai:ready',
        event: {},
        status: 'done',
        created: t,
        finished: t,
        attempts: 0,
      },
    ],
    meta: { digest_sent: '2023-11-14' },
  };
  await writeFile(file, JSON.stringify(ledger));
  const store = new JobStore(file, quiet);
  await store.load();
  assert.equal(store.meta.digest_sent, '2023-11-14');
  assert.equal(store.meta.provider_breakers, undefined);
  const b = new ProviderBreaker(store, () => t, quiet);
  assert.equal(await b.reportFailure('tier-a', 'conv-1'), false);
  assert.equal(await b.reportFailure('tier-a', 'conv-2'), false);
  assert.equal(await b.reportFailure('tier-a', 'conv-3'), true);
  await store.persist(t);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.version, LEDGER_VERSION);
  assert.equal(saved.meta.digest_sent, '2023-11-14');
  assert.equal(saved.jobs.length, 1);
  assert.equal(saved.jobs[0].id, 'job-1');
  assert.deepEqual(Object.keys(saved.meta.provider_breakers!), ['tier-a']);
});

test('overlapping failures on two tiers are both kept', async () => {
  await fresh();
  await Promise.all([breaker.reportFailure('tier-a', 'conv-1'), breaker.reportFailure('tier-b', 'conv-2')]);
  assert.equal(jobs.meta.provider_breakers?.['tier-a']?.failures.length, 1);
  assert.equal(jobs.meta.provider_breakers?.['tier-b']?.failures.length, 1);
});

test('a provider trial that cannot be trusted reopens like a clone trial: its owner has whitespace or it started in the future', async () => {
  await fresh();
  await failures();
  t += PROVIDER_BREAKER_HOLD_MS;
  for (const bad of [
    { owner: 'has space', started: t },
    { owner: 'o/r#1:ai:ready', started: t + 1000 },
  ]) {
    await jobs.commitMeta(
      'provider_breakers',
      (records) => {
        records!['tier-a']!.state = 'half_open';
        records!['tier-a']!.trial = { owner: bad.owner, conversation: null, started: bad.started, deadline: t + 1000 };
        return records;
      },
      t,
    );
    assert.equal(breaker.snapshot('tier-a').state, 'open');
  }
});

test('the time of the last provider failure of a tier is kept, including a late failure while open, and survives a restart', async () => {
  await fresh();
  assert.equal(breaker.lastFailureAt('tier-a'), null);
  await breaker.reportFailure('tier-a', 'conv-1');
  t += 1000;
  await breaker.reportFailure('tier-a', 'conv-2');
  assert.equal(breaker.lastFailureAt('tier-a'), t);
  assert.equal(breaker.lastFailureAt('tier-b'), null);

  await breaker.reportFailure('tier-a', 'conv-3');
  assert.equal(breaker.snapshot('tier-a').state, 'open');
  assert.equal(breaker.lastFailureAt('tier-a'), t, 'the failure that opened the tier is the last one counted');

  const reopened = new JobStore(file, quiet);
  await reopened.load();
  assert.equal(new ProviderBreaker(reopened, () => t, quiet).lastFailureAt('tier-a'), t);
});
