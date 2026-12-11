import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { E2eController } from '../src/e2e/controller.ts';
import { JobStore } from '../src/store/jobs.ts';
import type { DirectConfig } from '../src/types.ts';
import type { Forge } from '../src/types/forge.ts';
import { loadConfig } from '../src/config.ts';
import { Dispatcher } from '../src/agent/dispatch.ts';
import type { Fetch } from '../src/types.ts';
import { FakeForge } from './helpers/world.ts';

test('changed repository cannot recover or replace a persisted checkpoint', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'e2e-restart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'jobs.json');
  const initial = new JobStore(file);
  const running = {
    version: '1', repository: 'owner/original', trigger: 'manual' as const, started: Date.now(),
    firstTicket: 10, defaultBranch: 'main', startTree: 'a', scenario: 'revert-on-red',
  };
  initial.meta.e2e = { running };
  await initial.persist();
  const jobs = new JobStore(file);
  await jobs.load();
  const controller = new E2eController({
    config: { e2e: { repository: 'owner/replacement' } } as DirectConfig,
    forge: {} as Forge, jobs, version: '2', logger: console,
    notifier: { wants: () => false, notify() {} },
  });
  await assert.rejects(() => controller.recoverInterrupted(), /repository/);
  assert.deepEqual(jobs.meta.e2e?.running, running);
});

test('restart retries the original checkpoint after work stops but restoration fails', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'e2e-restart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'jobs.json');
  const repository = 'owner/e2e';
  const config = loadConfig({
    FORGE_WEBHOOK_SECRET: 'test-secret-for-e2e-recovery',
    OPENHANDS_API_URL: 'https://openhands.example', OPENHANDS_API_KEY: 'k'.repeat(24),
    ALLOWED_REPOS: repository, E2E_REPO: repository,
    FORGE_URL: 'https://forge.example', FORGE_TOKEN: 't'.repeat(40),
    LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222', tier: 'free' } }),
  });
  if (config.mode !== 'direct') throw new Error('test requires direct mode');
  const forge = new FakeForge();
  const baseline = forge.branchTip(repository, 'main');
  const older = forge.createIssue(repository, 'older', '');
  const ticket = forge.createIssue(repository, 'interrupted', '');
  const head = `ai/issue-${ticket.number}`;
  forge.commitOn(head, 'main', { 'e2e/red.marker': 'broken' });
  const pull = forge.openPull(head, 'red', ticket.number);
  Object.assign(pull.head, { repo: { full_name: repository } });
  forge.mergePull(pull.number);
  const revert = `ai/revert-${pull.number}`;
  forge.commitOn(revert, 'main', {});
  Object.assign(forge.openPull(revert, 'revert', ticket.number).head, { repo: { full_name: repository } });
  forge.commitOn(`ai/issue-${older.number}`, baseline, {});
  const initial = new JobStore(file);
  const running = {
    version: '1', repository, trigger: 'manual' as const, started: Date.now(),
    firstTicket: ticket.number, defaultBranch: 'main', startTree: baseline, scenario: 'revert-on-red',
  };
  initial.meta.e2e = { running };
  const id = '11111111-1111-4111-8111-111111111111';
  for (const status of ['running', 'queued'] as const) initial.add({
    status, created: Date.now(), key: `${repository}#${ticket.number}:${status}`, label: 'ai:ready',
    ...(status === 'running' ? { conversation_id: id } : {}),
    event: {
      type: 'issues.labeled', source: 'forgejo', sender: { login: null },
      repository: { full_name: repository, clone_url: null, html_url: null, default_branch: 'main' },
      issue: { number: ticket.number, title: 'interrupted', body: '', html_url: null, comments: 0, labels: [] },
    },
  });
  await initial.persist();
  let executionStatus = 'running';
  const send: Fetch = async (url, init) => {
    assert.equal(new URL(String(url)).pathname, `/api/conversations/${id}${init?.method === 'POST' ? '/pause' : ''}`);
    if (init?.method === 'POST') executionStatus = 'paused';
    return Response.json({ execution_status: executionStatus });
  };
  const restart = async () => {
    const jobs = new JobStore(file);
    await jobs.load();
    const dispatcher = new Dispatcher(config, jobs, send);
    return { jobs, controller: new E2eController({
      config, jobs, forge: forge as unknown as Forge, version: '1', logger: console,
      notifier: { wants: () => false, notify() {} },
      quiesce: (repo, tickets, pulls) => dispatcher.quiesceE2eJobs(repo, tickets, pulls),
    }) };
  };
  const first = await restart();
  forge.progress = (_: FakeForge, action: string) => {
    if (action !== 'compare') return;
    assert.equal(executionStatus, 'paused');
    assert.ok(first.jobs.list(true).every((job) => job.status !== 'running' && job.status !== 'queued'));
    throw new Error('restore failed');
  };
  await assert.rejects(first.controller.recoverInterrupted(), /restore failed/);
  assert.deepEqual(first.controller.start('manual'), { status: 'busy' });
  const second = await restart();
  assert.deepEqual(second.jobs.meta.e2e?.running, running);
  forge.progress = () => {};
  await second.controller.recoverInterrupted();
  assert.equal(second.jobs.meta.e2e?.running, undefined);
  assert.deepEqual(forge.snapshotOf('main'), forge.snapshotOf(baseline));
  assert.equal(ticket.state, 'closed');
  assert.equal(older.state, 'open');
  assert.equal(forge.branchTip(repository, head) !== null, false);
  assert.equal(forge.branchTip(repository, revert) !== null, false);
  assert.equal(forge.branchTip(repository, `ai/issue-${older.number}`) !== null, true);
  assert.equal(second.controller.state()?.interrupted?.scenario, 'revert-on-red');
});
