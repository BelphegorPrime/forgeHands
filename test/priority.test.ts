import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from '../src/store/jobs.ts';
// @ts-ignore -- the helper module is untyped
import { ctx, buildQueue, startOrder } from './helpers/direct.ts';

let dir: string;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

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
  await writeFile(
    file,
    JSON.stringify({
      version: 2,
      jobs: [],
      priority_setters_proven: {
        'owner/repo#1': { 'ai:priority': 'marcel' },
        'owner/repo#2': { 'ai:priority': 3 },
        'owner/repo#3': ['marcel'],
        'owner/repo#4': { good: 'alice', bad: null },
      },
    }),
  );
  const lines: string[] = [];
  const store = new JobStore(file, {
    error: (...args: unknown[]) => {
      lines.push(args.join(' '));
    },
  });
  await store.load();
  assert.deepEqual([...store.prioritySetters], [['owner/repo#1', { 'ai:priority': 'marcel' }]]);
  assert.deepEqual(lines, [
    'ledger: dropped an invalid entry of priority_setters_proven (owner/repo#2)',
    'ledger: dropped an invalid entry of priority_setters_proven (owner/repo#3)',
    'ledger: dropped an invalid entry of priority_setters_proven (owner/repo#4)',
  ]);
});

// ---- recordLabels: who added a configured priority label (#356)
const payloadFor = (labels: string[], login?: string) => ({
  action: 'label_updated',
  repository: { full_name: 'o/a' },
  issue: { number: 11, labels: labels.map((name) => ({ name })) },
  ...(login === undefined ? {} : { sender: { login } }),
});
const allowA = new Set(['o/a']);
async function labelled(extra: Record<string, string> = { PRIORITY_LABELS: '{"bug":30}' }) {
  const { dispatcher, jobs } = await buildQueue({ ALLOWED_REPOS: 'o/a', ...extra }, []);
  return { dispatcher, jobs };
}

const payloadAs = (action: string, labels: string[], login?: string) => ({ ...payloadFor(labels, login), action });

test('a label-change delivery after a known snapshot attributes the added label to its sender', async () => {
  const { dispatcher, jobs } = await labelled();
  dispatcher.recordLabels(payloadAs('opened', ['ai:ready'], 'openhands'), allowA);
  dispatcher.recordLabels(payloadFor(['Bug', 'ai:ready'], 'Marcel'), allowA);
  await jobs.persist(ctx.clock);
  assert.deepEqual(jobs.prioritySetters.get('o/a#11'), { bug: 'marcel' });
});

test('first sight of a label is no proof: no setter without a previous snapshot', async () => {
  const { dispatcher, jobs } = await labelled();
  dispatcher.recordLabels(payloadFor(['bug'], 'marcel'), allowA);
  await jobs.persist(ctx.clock);
  assert.equal(jobs.prioritySetters.has('o/a#11'), false);
  assert.deepEqual(jobs.getLabels('o/a#11'), ['bug']);
});

test('a human edit of an already labelled issue does not make the human its setter', async () => {
  const { dispatcher, jobs } = await labelled();
  dispatcher.recordLabels(payloadAs('opened', [], 'openhands'), allowA);
  dispatcher.recordLabels(payloadAs('edited', ['bug'], 'marcel'), allowA);
  await jobs.persist(ctx.clock);
  assert.equal(jobs.prioritySetters.has('o/a#11'), false);
});

test('an unchanged label keeps its first setter when another sender edits the issue', async () => {
  const { dispatcher, jobs } = await labelled();
  dispatcher.recordLabels(payloadAs('opened', [], 'openhands'), allowA);
  dispatcher.recordLabels(payloadFor(['bug'], 'marcel'), allowA);
  dispatcher.recordLabels(payloadFor(['bug', 'ai:ready'], 'openhands-agent'), allowA);
  await jobs.persist(ctx.clock);
  assert.deepEqual(jobs.prioritySetters.get('o/a#11'), { bug: 'marcel' });
});

test('removing a priority label clears its setter', async () => {
  const { dispatcher, jobs } = await labelled();
  dispatcher.recordLabels(payloadAs('opened', [], 'openhands'), allowA);
  dispatcher.recordLabels(payloadFor(['bug'], 'marcel'), allowA);
  dispatcher.recordLabels(payloadFor([], 'marcel'), allowA);
  await jobs.persist(ctx.clock);
  assert.equal(jobs.prioritySetters.has('o/a#11'), false);
  assert.deepEqual(jobs.getLabels('o/a#11'), []);
});

test('a payload without a sender records an empty setter', async () => {
  const { dispatcher, jobs } = await labelled();
  dispatcher.recordLabels(payloadAs('opened', [], 'openhands'), allowA);
  dispatcher.recordLabels(payloadFor(['bug']), allowA);
  await jobs.persist(ctx.clock);
  assert.deepEqual(jobs.prioritySetters.get('o/a#11'), { bug: '' });
});

test('without PRIORITY_LABELS no setter is recorded, the snapshot still is', async () => {
  const { dispatcher, jobs } = await labelled({});
  dispatcher.recordLabels(payloadFor(['bug'], 'marcel'), allowA);
  await jobs.persist(ctx.clock);
  assert.equal(jobs.prioritySetters.size, 0);
  assert.deepEqual(jobs.getLabels('o/a#11'), ['bug']);
});

// ---- the scheduler sorts by label priority after begun work (#357)
const tenAndEleven: Array<[string, number]> = Array.from({ length: 11 }, (_, i) => ['o/a', i + 1]);
const queueWith = (extra: Record<string, string> = {}) =>
  buildQueue({ ALLOWED_REPOS: 'o/a', HUMAN_LOGIN: 'marcel', PRIORITY_LABELS: '{"bug":30}', ...extra }, tenAndEleven);
const mark = (jobs: JobStore, number: number, labels: string[], setter?: string) => {
  jobs.setLabels('o/a#' + number, labels);
  if (setter !== undefined) for (const label of labels) jobs.setPrioritySetter('o/a#' + number, label, setter);
};

test('(a) a priority label set by HUMAN_LOGIN starts its ticket first', async () => {
  const { jobs, dispatcher } = await queueWith();
  mark(jobs, 11, ['bug'], 'marcel');
  assert.deepEqual(await startOrder(dispatcher, jobs, 2), ['o/a#11', 'o/a#1']);
});

test('(b) a priority label set by an agent is ignored and logged once', async () => {
  const { jobs, dispatcher } = await queueWith();
  const lines: string[] = [];
  dispatcher.logger = {
    error: (...args: unknown[]) => {
      lines.push(args.join(' '));
    },
  };
  mark(jobs, 11, ['bug'], 'openhands-agent');
  assert.deepEqual(await startOrder(dispatcher, jobs, 1), ['o/a#1']);
  await jobs.persist(Date.now()); // a normal persist must not prune the once-only note
  assert.deepEqual(await startOrder(dispatcher, jobs, 1), ['o/a#2']);
  assert.deepEqual(
    lines.filter((line) => line.startsWith('priority label')),
    ['priority label bug on o/a#11 was added by openhands-agent, not by HUMAN_LOGIN: ignored'],
  );
});

test('(c) a label set through the control API counts without HUMAN_LOGIN', async () => {
  const { jobs, dispatcher } = await buildQueue({ ALLOWED_REPOS: 'o/a', PRIORITY_LABELS: '{"bug":30}' }, tenAndEleven);
  mark(jobs, 11, ['bug'], '@control');
  assert.deepEqual(await startOrder(dispatcher, jobs, 1), ['o/a#11']);
});

test('(d) a removed label no longer counts, even though the queued event still carries it', async () => {
  const { jobs, dispatcher } = await queueWith();
  const job = jobs.list('queued').find((entry) => entry.event.issue.number === 11)!;
  job.event.issue.labels = ['bug'];
  mark(jobs, 11, ['bug'], 'marcel');
  jobs.clearPrioritySetter('o/a#11', 'bug');
  jobs.setLabels('o/a#11', []);
  assert.deepEqual(await startOrder(dispatcher, jobs, 1), ['o/a#1']);
});

test('(e) the highest counting value wins and a negative one sorts after zero', async () => {
  const { jobs, dispatcher } = await queueWith({ PRIORITY_LABELS: '{"prio:high":50,"bug":30,"prio:low":-20}' });
  mark(jobs, 1, ['prio:low'], 'marcel');
  mark(jobs, 10, ['bug'], 'marcel');
  mark(jobs, 11, ['bug', 'prio:high', 'prio:low'], 'marcel');
  assert.deepEqual(await startOrder(dispatcher, jobs, 3), ['o/a#11', 'o/a#10', 'o/a#2']);
});

test('(f) without PRIORITY_LABELS the order stays by number', async () => {
  const { jobs, dispatcher } = await buildQueue({ ALLOWED_REPOS: 'o/a', HUMAN_LOGIN: 'marcel' }, tenAndEleven);
  mark(jobs, 11, ['bug'], 'marcel');
  assert.deepEqual(await startOrder(dispatcher, jobs, 2), ['o/a#1', 'o/a#2']);
});

test('(g) begun work of lower priority still goes first', async () => {
  const { jobs, dispatcher } = await queueWith();
  mark(jobs, 11, ['bug'], 'marcel');
  const begun = jobs.list('queued').find((entry) => entry.event.issue.number === 5)!;
  begun.event.pull_request = { number: 40, head_ref: 'ai/issue-5', html_url: '' };
  assert.deepEqual(await startOrder(dispatcher, jobs, 2), ['o/a#5', 'o/a#11']);
});

test('setters of a ledger from before #357 do not count, except @control', async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-priority-'));
  const file = join(dir, 'jobs.json');
  await writeFile(
    file,
    JSON.stringify({
      version: 3,
      jobs: [],
      labels: { 'o/a#11': { labels: ['bug'], seen: Date.now() }, 'o/a#12': { labels: ['bug'], seen: Date.now() } },
      priority_setters: { 'o/a#11': { bug: 'marcel' }, 'o/a#12': { bug: '@control' } },
    }),
  );
  const store = new JobStore(file);
  await store.load();
  assert.equal(store.prioritySetters.has('o/a#11'), false);
  assert.deepEqual(store.prioritySetters.get('o/a#12'), { bug: '@control' });
  await store.persist();
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(saved.priority_setters, undefined);
  assert.deepEqual(saved.priority_setters_proven, { 'o/a#12': { bug: '@control' } });
});
