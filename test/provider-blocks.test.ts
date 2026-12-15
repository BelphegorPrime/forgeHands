// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { handOver as handOverTo } from '../src/agent/handover.ts';
import { ProviderBlocks } from '../src/agent/provider-blocks.ts';
import { ForgejoForge } from '../src/forge/forgejo/index.ts';
import { JobStore } from '../src/store/jobs.ts';

const repo = 'owner/hello';
const t0 = Date.parse('2026-12-06T15:45:19Z');
const sha = 'a'.repeat(40);
const quiet = { error() {}, log() {} };

// A Forgejo that answers the calls the block needs: the timeline, the labels, the subject, the user and the label removal. A removal
// can be made to fail after the forge has applied it (a lost response), which is the case the intent receipt is for.
function forgejo({ pull = false } = {}) {
  const fake = {
    calls: [],
    labels: [
      { id: 85, name: 'ai:ready' },
      { id: 86, name: 'ai:blocked' },
    ],
    // The repository's labels: a label removed from the ticket still exists here, so it can be put back by id.
    repo: [
      { id: 85, name: 'ai:ready' },
      { id: 86, name: 'ai:blocked' },
    ],
    timeline: [],
    nextId: 1000,
    state: 'open',
    head: sha,
    loseNextDelete: false,
    // Runs once, just before the next removal: a human's change made in the window between our read and our removal.
    onDelete: null,
    // When set, the timeline cannot be read again once the next removal has happened.
    unreadableAfterDelete: false,
    timelineBroken: false,
    comments: [],
  };
  const entry = (id, body, name, login, at) => ({
    id,
    type: 'label',
    body,
    created_at: new Date(at).toISOString(),
    label: { id: 1, name },
    user: { login },
  });
  fake.add = (name, login, at = t0) => {
    fake.timeline.push(entry(fake.nextId++, '1', name, login, at));
    if (!fake.labels.some((label) => label.name === name)) {
      const known = fake.repo.find((label) => label.name === name) ?? { id: 90 + fake.repo.length, name };
      if (!fake.repo.includes(known)) fake.repo.push(known);
      fake.labels.push(known);
    }
  };
  fake.remove = (name, login, at = t0 + 1) => {
    fake.timeline.push(entry(fake.nextId++, '', name, login, at));
    fake.labels = fake.labels.filter((label) => label.name !== name);
  };
  fake.call = async (_repository, method, path, body) => {
    fake.calls.push(method + ' ' + path);
    if (method === 'GET' && path === '/user') return { login: 'ForgeHands' };
    if (method === 'GET' && path === '/labels?limit=100') return fake.repo;
    if (method === 'POST' && path === '/issues/7/comments') {
      fake.comments.push(body.body);
      return null;
    }
    if (method === 'POST' && path === '/issues/7/labels') {
      for (const id of body.labels) fake.add(fake.repo.find((label) => label.id === id).name, 'forgehands');
      return null;
    }
    if (method === 'POST' && path === '/labels') throw new Error('the label should have been found, not created');
    const timeline = /^\/issues\/7\/timeline\?limit=50&page=(\d+)$/.exec(path);
    if (method === 'GET' && timeline) {
      if (fake.timelineBroken) throw new Error('timeline unreadable');
      const page = Number(timeline[1]);
      return fake.timeline.slice((page - 1) * 50, page * 50);
    }
    if (method === 'GET' && path === '/issues/7/labels') return fake.labels;
    const deleted = /^\/issues\/7\/labels\/(\d+)$/.exec(path);
    if (method === 'DELETE' && deleted) {
      const hook = fake.onDelete;
      fake.onDelete = null;
      hook?.();
      const label = fake.labels.find((entry) => String(entry.id) === deleted[1]);
      if (label) fake.remove(label.name, 'forgehands');
      if (fake.unreadableAfterDelete) fake.timelineBroken = true;
      if (fake.loseNextDelete) {
        fake.loseNextDelete = false;
        throw new Error('connection lost after the removal');
      }
      return null;
    }
    if (method === 'GET' && path === '/issues/7') return { number: 7, state: fake.state };
    if (method === 'GET' && path === '/pulls/7')
      return { number: 7, state: fake.state, head: { ref: 'b', sha: fake.head } };
    throw new Error('unexpected ' + method + ' ' + path);
  };
  fake.forge = new ForgejoForge(fake.call);
  return fake;
}

// The breaker's answer about the tier: a test sets when it recovered, the breaker's own logic has its own tests.
function breaker() {
  return {
    recoveredAt: null,
    failedAt: null,
    lastFailureAt() {
      return this.failedAt;
    },
    snapshot() {
      return { state: this.recoveredAt === null ? 'open' : 'closed', since: null, retry_at: null, trial_until: null };
    },
    recoveryClosedAt() {
      return this.recoveredAt;
    },
  };
}

let dir;
let counter = 0;
let jobs;
let clock;
let fake;
let tier;
// What ProviderBlocks hands over to a human: the event, the text and the reason, one entry per hand-over.
let handedOver;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'provider-blocks-'));
  jobs = new JobStore(join(dir, 'jobs-' + counter++ + '.json'));
  clock = t0 + 1000;
  fake = forgejo();
  tier = breaker();
  handedOver = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const config = (extra = {}) => ({
  routes: new Map([
    ['ai:ready', { tier: 'free', profile: 'worker' }],
    ['ai:fallback', { tier: 'backup', profile: 'worker' }],
  ]),
  blockedLabel: 'ai:blocked',
  forgeAccess: {},
  dryRun: false,
  dryRunRepos: new Set(),
  providerBlocks: { release: true, sweepLimit: 5, quietMs: 0, maxReleases: 2 },
  ...extra,
});

// The real hand-over, as the dispatcher wires it: the comment and the blocked label go through the forge fake.
const silent = { wants: () => false, notify() {} };
function blocks(extra = {}, ledger = jobs) {
  return new ProviderBlocks({
    config: config(extra),
    forge: fake.forge,
    jobs: ledger,
    breaker: tier,
    logger: quiet,
    now: () => clock,
    handOverTarget: (target, text, options) =>
      handOverTo(
        { config: config(extra), forge: fake.forge, notifier: silent, logger: quiet, note() {}, now: () => clock },
        target,
        text,
        options,
      ),
    markForHuman: async (event, text, reason) => {
      handedOver.push({ event, text, reason });
    },
  });
}

// One hand-over as the run watcher does it: the watermark is read before the label is added, then the block is recorded.
async function handOver(job, { label = 'ai:blocked', login = 'forgehands', at = t0 } = {}) {
  const mark = await blocks().watermark(job);
  fake.add(label, login, at);
  return blocks().record(job, 'free', mark);
}
// A recording without a new label add: whatever the ticket already carries is judged.
async function recordNow(job) {
  return blocks().record(job, 'free', await blocks().watermark(job));
}

// A job that ran out of provider retries on issue #7 (or its pull request, when `pull` is set).
function exhaustedJob({ pull = false } = {}) {
  const event = {
    type: 'issues.labeled',
    label: 'ai:ready',
    repository: { full_name: repo, default_branch: 'main' },
    issue: { number: 7, title: 'Fix it', body: '', labels: [], html_url: 'https://forge.example/owner/hello/issues/7' },
    sender: { login: 'marcel' },
  };
  if (pull)
    event.pull_request = { number: 7, head_ref: 'ai/issue-7', html_url: 'https://forge.example/owner/hello/pulls/7' };
  return jobs.add({
    key: repo + '#7:ai:ready',
    label: 'ai:ready',
    status: 'failed',
    created: t0 - 3600000,
    finished: t0 - 60000,
    attempts: 0,
    infra_retry: 3,
    infra_kind: 'provider',
    conversation_id: 'conv-1',
    event,
  });
}

test('a provider block is recorded only when the newest label change is ForgeHands adding the blocked label', async () => {
  const job = exhaustedJob();
  assert.equal(await handOver(job), true);
  assert.equal(Object.values(jobs.meta.provider_blocks).length, 1);

  // A human adding another label after the block makes the block not ForgeHands' last word: nothing is recorded for it.
  fake.add('ai:ready', 'marcel', t0 + 10);
  const later = exhaustedJob();
  assert.equal(await recordNow(later), false);
  assert.equal(Object.values(jobs.meta.provider_blocks).length, 1);
});

test('a provider block written by another account is not recorded', async () => {
  const job = exhaustedJob();
  assert.equal(await handOver(job, { login: 'marcel' }), false);
  assert.equal(jobs.meta.provider_blocks, undefined);
});

test('a pull request block records the head it was set on', async () => {
  const job = exhaustedJob({ pull: true });
  assert.equal(await handOver(job), true);
  const [record] = Object.values(jobs.meta.provider_blocks);
  assert.equal(record.subject, 'pull');
  assert.equal(record.head, sha);
});

test('a recovered tier releases the owned block once: the label goes, the job waits again with its budget reset, the records go', async () => {
  const job = exhaustedJob();
  await handOver(job);
  tier.recoveredAt = t0 + 500;
  const host = blocks();
  assert.equal(await host.sweep(), true);
  assert.deepEqual(
    fake.labels.map((label) => label.name),
    ['ai:ready'],
  );
  assert.equal(job.status, 'queued');
  assert.equal(job.infra_retry, 0);
  assert.equal(job.infra_since, undefined);
  assert.equal(job.result, undefined);
  assert.equal(jobs.meta.provider_blocks, undefined);
  assert.equal(jobs.meta.provider_releases, undefined);
  const removals = fake.calls.filter((call) => call.startsWith('DELETE')).length;
  assert.equal(await host.sweep(), false);
  assert.equal(fake.calls.filter((call) => call.startsWith('DELETE')).length, removals);
});

test('a block a human set again after ForgeHands is not released, and its record is dropped', async () => {
  const job = exhaustedJob();
  await handOver(job);
  fake.remove('ai:blocked', 'marcel', t0 + 5);
  fake.add('ai:blocked', 'marcel', t0 + 6);
  tier.recoveredAt = t0 + 500;
  assert.equal(await blocks().sweep(), true);
  assert.equal(jobs.meta.provider_blocks, undefined);
  assert.equal(job.status, 'failed');
  assert.ok(fake.labels.some((label) => label.name === 'ai:blocked'));
});

test('a tier that has not recovered is not read from the forge at all', async () => {
  const job = exhaustedJob();
  await handOver(job);
  const before = fake.calls.length;
  assert.equal(await blocks().sweep(), false);
  assert.equal(fake.calls.length, before);
  assert.equal(Object.values(jobs.meta.provider_blocks).length, 1);
});

test('a removal whose response was lost is confirmed after the restart, without a second removal', async () => {
  const job = exhaustedJob();
  await handOver(job);
  tier.recoveredAt = t0 + 500;
  fake.loseNextDelete = true;
  assert.equal(await blocks().sweep(), false, 'the block stays until the release is confirmed');
  assert.equal(job.status, 'failed');
  assert.ok(jobs.meta.provider_releases, 'the intent is durable before the removal');
  const removals = () => fake.calls.filter((call) => call.startsWith('DELETE')).length;
  assert.equal(removals(), 1);

  assert.equal(await blocks().sweep(), true);
  assert.equal(job.status, 'queued');
  assert.equal(removals(), 1, 'the label was already gone, so the release is reconciled, not repeated');
  assert.equal(jobs.meta.provider_blocks, undefined);
});

test('a forge that cannot give the complete label history keeps the block and decides nothing', async () => {
  const job = exhaustedJob();
  await handOver(job);
  fake.timeline.push({
    id: 5000,
    type: 'label',
    body: 'maybe',
    created_at: 'x',
    label: { name: 'ai:blocked' },
    user: null,
  });
  tier.recoveredAt = t0 + 500;
  assert.equal(await blocks().sweep(), false);
  assert.equal(job.status, 'failed');
  assert.equal(Object.values(jobs.meta.provider_blocks).length, 1);
  assert.equal(fake.calls.filter((call) => call.startsWith('DELETE')).length, 0);
});

test('a dry-run repository is read but never written, and its block stays for the real run', async () => {
  const job = exhaustedJob();
  await handOver(job);
  tier.recoveredAt = t0 + 500;
  assert.equal(await blocks({ dryRun: true, dryRunRepos: new Set() }).sweep(), false);
  assert.equal(job.status, 'failed');
  assert.equal(fake.calls.filter((call) => call.startsWith('DELETE')).length, 0);
  assert.ok(fake.labels.some((label) => label.name === 'ai:blocked'));
});

test('a label an earlier block already put on the ticket is not taken for this hand-over', async () => {
  // ForgeHands added the blocked label for an earlier reason; the provider hand-over adds nothing new, so it records no block.
  fake.add('ai:blocked', 'forgehands', t0 - 1000);
  const job = exhaustedJob();
  assert.equal(await recordNow(job), false);
  assert.equal(jobs.meta.provider_blocks, undefined);
});

test('no block is recorded when the forge cannot give the label history before the hand-over', async () => {
  const job = exhaustedJob();
  fake.timeline.push({
    id: 5000,
    type: 'label',
    body: 'maybe',
    created_at: 'x',
    label: { name: 'ai:blocked' },
    user: null,
  });
  const mark = await blocks().watermark(job);
  assert.equal(mark, null);
  assert.equal(await blocks().record(job, 'free', 0), false);
});

test('a job that ran on its fallback route releases the block of the fallback tier', async () => {
  const job = exhaustedJob();
  Object.assign(job, { fell_back: 'ai:fallback' });
  const mark = await blocks().watermark(job);
  fake.add('ai:blocked', 'forgehands', t0);
  assert.equal(await blocks().record(job, 'backup', mark), true);
  tier.recoveredAt = t0 + 500;
  assert.equal(await blocks().sweep(), true);
  assert.equal(job.status, 'queued');
  assert.deepEqual(
    fake.labels.map((label) => label.name),
    ['ai:ready'],
  );
});

test('PROVIDER_BLOCK_RELEASE off records no new block and sweeps nothing, and keeps the records already in the ledger', async () => {
  const job = exhaustedJob();
  const off = { providerBlocks: { release: false, sweepLimit: 5, quietMs: 0, maxReleases: 2 } };
  // A block recorded while the release was on is kept, untouched, even though its tier has recovered.
  await handOver(job);
  const recorded = JSON.stringify(jobs.meta.provider_blocks);
  tier.recoveredAt = t0 + 500;
  const before = fake.calls.length;
  assert.equal(await blocks(off).sweep(), false);
  assert.equal(fake.calls.length, before);
  assert.equal(JSON.stringify(jobs.meta.provider_blocks), recorded);
  // A new hand-over with the switch off records nothing, even though the label add is ForgeHands' own.
  const other = exhaustedJob();
  const mark = await blocks(off).watermark(other);
  fake.add('ai:blocked', 'forgehands', t0 + 2);
  assert.equal(await blocks(off).record(other, 'free', mark), false);
  assert.equal(Object.values(jobs.meta.provider_blocks).length, 1);
});

test('a block survives a restart: the reloaded ledger releases it once', async () => {
  const job = exhaustedJob();
  await handOver(job);
  await jobs.persist(clock);
  const reloaded = new JobStore(jobs.file, quiet);
  await reloaded.load();
  tier.recoveredAt = t0 + 500;
  const host = blocks({}, reloaded);
  assert.equal(await host.sweep(), true);
  assert.equal(reloaded.list().find((entry) => entry.id === job.id).status, 'queued');
  assert.equal(reloaded.meta.provider_blocks, undefined);
  assert.equal(fake.calls.filter((call) => call.startsWith('DELETE')).length, 1);
});

test('a human change between the read and the removal re-adds the blocked label, hands the ticket over and releases nothing', async () => {
  const job = exhaustedJob();
  await handOver(job);
  tier.recoveredAt = t0 + 500;
  // A human re-adds the label after ForgeHands read the history and before it removes the label.
  fake.onDelete = () => fake.add('ai:blocked', 'marcel', t0 + 2);
  assert.equal(await blocks().sweep(), true);
  assert.equal(job.status, 'failed', 'the job is not queued again');
  assert.ok(
    fake.labels.some((label) => label.name === 'ai:blocked'),
    'the blocked label is put back',
  );
  assert.equal(fake.comments.length, 1, 'the human is told why, in one comment');
  assert.ok(fake.comments[0].includes('ForgeHands:'));
  assert.equal(jobs.meta.provider_blocks, undefined);
  assert.equal(jobs.meta.provider_releases, undefined, 'the release is not recorded as done');
});

test('a label history that cannot be read after the removal re-adds the label and hands the ticket over', async () => {
  const job = exhaustedJob();
  await handOver(job);
  tier.recoveredAt = t0 + 500;
  fake.unreadableAfterDelete = true;
  assert.equal(await blocks().sweep(), true);
  assert.equal(job.status, 'failed', 'an unconfirmed history is never taken for a clean release');
  assert.ok(fake.labels.some((label) => label.name === 'ai:blocked'));
  assert.equal(fake.comments.length, 1);
  assert.equal(jobs.meta.provider_blocks, undefined);
  assert.equal(jobs.meta.provider_releases, undefined);
});

test('a clean removal releases the block exactly once, with no comment and no second removal', async () => {
  const job = exhaustedJob();
  await handOver(job);
  tier.recoveredAt = t0 + 500;
  assert.equal(await blocks().sweep(), true);
  assert.equal(job.status, 'queued');
  assert.deepEqual(
    fake.labels.map((label) => label.name),
    ['ai:ready'],
  );
  assert.equal(fake.comments.length, 0, 'nobody is handed the ticket when nothing changed');
  assert.equal(fake.calls.filter((call) => call.startsWith('DELETE')).length, 1);
  assert.equal(await blocks().sweep(), false);
  assert.equal(fake.calls.filter((call) => call.startsWith('DELETE')).length, 1);
});

test('a provider block is not released while its tier had a provider failure inside the quiet period', async () => {
  const job = exhaustedJob();
  await handOver(job);
  tier.recoveredAt = t0 + 500;
  tier.failedAt = t0 + 600;
  const quieter = { providerBlocks: { release: true, sweepLimit: 5, quietMs: 1000, maxReleases: 2 } };
  clock = t0 + 1500;
  assert.equal(await blocks(quieter).sweep(), false, 'the last failure was 900 ms ago');
  assert.equal(job.status, 'failed');
  assert.equal(fake.calls.filter((call) => call.startsWith('DELETE')).length, 0);
  assert.ok(Object.values(jobs.meta.provider_blocks).length === 1, 'the block stays for the next pass');

  clock = t0 + 1600;
  assert.equal(await blocks(quieter).sweep(), true, 'the quiet period has passed since the last failure');
  assert.equal(job.status, 'queued');
  assert.equal(jobs.meta.provider_blocks, undefined);
});

test('a provider block released maxReleases times stays with a human: the release over the cap is refused and handed over', async () => {
  const job = exhaustedJob();
  for (let cycle = 1; cycle <= 2; cycle++) {
    const at = t0 + 10000 * cycle;
    await handOver(job, { at });
    tier.recoveredAt = at + 500;
    clock = at + 1000;
    assert.equal(await blocks().sweep(), true, 'release ' + cycle + ' is within the cap');
    assert.equal(job.status, 'queued');
    job.status = 'failed';
  }
  assert.equal(job.provider_releases, 2);
  assert.equal(handedOver.length, 0);

  const at = t0 + 30000;
  await handOver(job, { at });
  tier.recoveredAt = at + 500;
  clock = at + 1000;
  assert.equal(await blocks().sweep(), true, 'the block is dropped once a human has it');
  assert.equal(job.status, 'failed', 'the third release is refused');
  assert.ok(
    fake.labels.some((label) => label.name === 'ai:blocked'),
    'the label stays on the ticket',
  );
  assert.equal(fake.calls.filter((call) => call.startsWith('DELETE')).length, 2);
  assert.equal(jobs.meta.provider_blocks, undefined);
  assert.equal(handedOver.length, 1);
  assert.equal(handedOver[0].reason, 'infrastructure');
  assert.equal(handedOver[0].event, job.event);
});

test('a provider block released maxReleases times keeps its release count across a restart and is then refused', async () => {
  const job = exhaustedJob();
  await handOver(job);
  tier.recoveredAt = t0 + 500;
  clock = t0 + 1000;
  assert.equal(
    await blocks({ providerBlocks: { release: true, sweepLimit: 5, quietMs: 0, maxReleases: 1 } }).sweep(),
    true,
  );
  await jobs.persist(clock);

  const reloaded = new JobStore(jobs.file, quiet);
  await reloaded.load();
  const again = reloaded.list().find((entry) => entry.id === job.id);
  assert.equal(again.provider_releases, 1, 'the job keeps the count of its releases');
  again.status = 'failed';
  fake.add('ai:blocked', 'forgehands', t0 + 20000);
  assert.equal(await blocks({}, reloaded).record(again, 'free', 0), true);
  const recorded = Object.values(reloaded.meta.provider_blocks)[0];
  assert.equal(recorded.releases, 1, 'the new block carries the count');

  tier.recoveredAt = t0 + 20500;
  clock = t0 + 21000;
  assert.equal(
    await blocks({ providerBlocks: { release: true, sweepLimit: 5, quietMs: 0, maxReleases: 1 } }, reloaded).sweep(),
    true,
  );
  assert.equal(again.status, 'failed', 'the second release is over the cap');
  assert.equal(handedOver.length, 1);
});

test('a recovery from before the block was added does not release it, and the block is kept rather than dropped', async () => {
  tier.recoveredAt = t0 + 500;
  const job = exhaustedJob();
  await handOver(job, { at: t0 + 1000 });
  clock = t0 + 2000;
  assert.equal(await blocks().sweep(), false, 'the recovery at +500 is older than the block at +1000');
  assert.equal(job.status, 'failed');
  assert.equal(Object.values(jobs.meta.provider_blocks).length, 1, 'the block is not dropped as retained');
  assert.equal(fake.calls.filter((call) => call.startsWith('DELETE')).length, 0);

  tier.recoveredAt = t0 + 1500;
  assert.equal(await blocks().sweep(), true, 'a recovery after the block releases it');
  assert.equal(job.status, 'queued');
});
