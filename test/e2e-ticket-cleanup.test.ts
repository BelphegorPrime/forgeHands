// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from '../src/store/jobs.ts';
import { TicketCleanup } from '../src/agent/ticket-cleanup.ts';
let dir;
let files = [];
afterEach(async () => {
  await Promise.all(files.map((file) => rm(file, { force: true })));
  files = [];
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});
async function setup() {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-e2e-cleanup-'));
  const file = join(dir, 'jobs.json');
  files.push(file);
  const jobs = new JobStore(file);
  await jobs.load();
  const cleanup = new TicketCleanup({ jobs, config: {}, logger: { error() {}, log() {} }, now: () => 1_000_000 });
  return { jobs, cleanup };
}
function add(
  jobs,
  { key = 'owner/repo#5:ai:ready', repository = 'owner/repo', number = 5, pr, status = 'queued', conversation_id } = {},
) {
  const event = {
    repository: { full_name: repository },
    issue: { number, title: 'T', body: 'B', html_url: 'https://example/issues/' + number, comments: 0, labels: [] },
  };
  if (pr !== undefined)
    event.pull_request = { number: pr, head_ref: 'branch', html_url: 'https://example/pulls/' + pr };
  return jobs.add({
    key,
    label: 'ai:ready',
    event,
    status,
    created: jobs.list(true).length + 1,
    ...(conversation_id ? { conversation_id } : {}),
  });
}
const select = (cleanup, tickets = [5], pulls = []) => cleanup.e2eJobs('owner/repo', tickets, pulls);
test('selects running, queued and waiting issue jobs of scope', async () => {
  const { jobs, cleanup } = await setup();
  const expected = ['running', 'queued', 'waiting'].map((status) => add(jobs, { status }));
  assert.deepEqual(select(cleanup), expected);
});
test('does not select done, failed or deleted jobs', async () => {
  const { jobs, cleanup } = await setup();
  for (const status of ['done', 'failed', 'deleted']) add(jobs, { status });
  assert.deepEqual(select(cleanup), []);
});
test('matches repository case-insensitively', async () => {
  const { jobs, cleanup } = await setup();
  const job = add(jobs, { repository: 'OWNER/REPO', key: 'OWNER/REPO#5:ai:ready' });
  assert.deepEqual(select(cleanup), [job]);
});
test('ignores same numbers in another repository', async () => {
  const { jobs, cleanup } = await setup();
  add(jobs, { repository: 'owner/other', key: 'owner/other#5:ai:ready' });
  assert.deepEqual(select(cleanup), []);
});
test('ignores repository whose name only starts with same text', async () => {
  const { jobs, cleanup } = await setup();
  add(jobs, { repository: 'owner/repo-extra', key: 'owner/repo-extra#5:ai:ready' });
  assert.deepEqual(select(cleanup), []);
});
test('selects a PR-keyed job by its pull request number, not linked issue number', async () => {
  const { jobs, cleanup } = await setup();
  const job = add(jobs, { key: 'owner/repo#5:review', number: 5, pr: 27 });
  assert.deepEqual(select(cleanup, [], [27]), [job]);
  assert.deepEqual(select(cleanup, [5], []), []);
});
test('does not select unrelated PR whose linked issue number equals scoped ticket', async () => {
  const { jobs, cleanup } = await setup();
  add(jobs, { key: 'owner/repo#5:review', number: 5, pr: 27 });
  assert.deepEqual(select(cleanup, [5], [28]), []);
});
test('does not match numeric substrings', async () => {
  const { jobs, cleanup } = await setup();
  add(jobs, { key: 'owner/repo#15:ai:ready' });
  add(jobs, { key: 'owner/repo#50:ai:ready' });
  assert.deepEqual(select(cleanup), []);
});
test('empty scope selects nothing', async () => {
  const { jobs, cleanup } = await setup();
  add(jobs);
  assert.deepEqual(select(cleanup, [], []), []);
});
test('keeps queued job with conversation_id in selection and selects after reload', async () => {
  const { jobs, cleanup } = await setup();
  const job = add(jobs, { conversation_id: 'conversation-1' });
  assert.deepEqual(select(cleanup), [job]);
  await jobs.persist();
  const loaded = new JobStore(join(dir, 'jobs.json'));
  await loaded.load();
  const again = new TicketCleanup({ jobs: loaded, config: {}, logger: { error() {}, log() {} }, now: () => 1_000_000 });
  assert.deepEqual(select(again), [loaded.list(true)[0]]);
});

test('drops only scoped queued and waiting jobs without conversations durably', async () => {
  const { jobs, cleanup } = await setup();
  const queued = add(jobs, { status: 'queued' });
  const waiting = add(jobs, { status: 'waiting', key: 'owner/repo#5:wait' });
  queued.waiting_for = 'job';
  queued.waiting_for_files = ['a'];
  queued.waiting_for_run = 'run';
  waiting.waiting_for = 'job';
  waiting.waiting_for_files = ['b'];
  waiting.waiting_for_run = 'run';
  const ownedPr = add(jobs, { key: 'owner/repo!pr27:review', pr: 27 });
  const unrelatedPr = add(jobs, { key: 'owner/repo#5:review', pr: 28 });
  const otherRepo = add(jobs, { key: 'owner/other#5:ready', repository: 'owner/other' });
  const continuation = add(jobs, { key: 'owner/repo#5:continuation', conversation_id: 'conv' });
  const running = add(jobs, { key: 'owner/repo#5:running', status: 'running' });
  const selected = [...select(cleanup, [5], [27])];
  await cleanup.dropUnstartedE2eJobs(selected);
  const loaded = new JobStore(join(dir, 'jobs.json'));
  await loaded.load();
  const rows = loaded.list();
  for (const original of [queued, waiting, ownedPr]) {
    const job = rows.find((row) => row.id === original.id);
    assert.equal(job.status, 'deleted');
    assert.ok(job.finished);
    assert.match(job.result, /^dropped:/);
    assert.equal('waiting_for' in job, false);
    assert.equal('waiting_for_files' in job, false);
    assert.equal('waiting_for_run' in job, false);
  }
  assert.equal(rows.find((row) => row.id === unrelatedPr.id).status, 'queued');
  assert.equal(rows.find((row) => row.id === otherRepo.id).status, 'queued');
  assert.equal(rows.find((row) => row.id === continuation.id).status, 'queued');
  assert.equal(rows.find((row) => row.id === continuation.id).conversation_id, 'conv');
  assert.equal(rows.find((row) => row.id === running.id).status, 'running');
  const empty = new TicketCleanup({ jobs: loaded, config: {}, logger: { error() {}, log() {} }, now: () => 1_000_000 });
  await empty.dropUnstartedE2eJobs([]);
  const reloaded = new JobStore(join(dir, 'jobs.json'));
  await reloaded.load();
  assert.deepEqual(
    reloaded.list().map((job) => job.status),
    rows.map((job) => job.status),
  );
  assert.equal(reloaded.list().find((row) => row.id === queued.id).status, 'deleted');
});

test('propagates persistence failure while dropping unstarted jobs', async () => {
  const { jobs, cleanup } = await setup();
  add(jobs);
  const selected = select(cleanup);
  jobs.persist = () => Promise.reject(new Error('disk full'));
  await assert.rejects(() => cleanup.dropUnstartedE2eJobs(selected), /disk full/);
});
