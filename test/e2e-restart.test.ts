import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createApp } from '../src/server/app.ts';
import { DeliveryStore } from '../src/store/deliveries.ts';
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
  initial.ledgerMeta.e2e = { running };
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

test('restart retries the original checkpoint after work stops but restoration fails', { timeout: 10_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'e2e-restart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'jobs.json');
  const repository = 'owner/e2e';
  const statusToken = 'test-status-token-for-e2e-recovery';
  const config = loadConfig({
    STATUS_TOKEN: statusToken,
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
  const runId = '11111111-2222-4333-8444-555555555555';
  const ticket = forge.createIssue(repository, 'interrupted', `<!-- forgehands-e2e:${runId} -->`);
  const unrelated = forge.createIssue(repository, 'unrelated', '');
  const unrelatedHead = `ai/issue-${unrelated.number}`;
  forge.commitOn(unrelatedHead, 'main', {});
  const unrelatedPull = forge.openPull(unrelatedHead, 'unrelated', unrelated.number);
  Object.assign(unrelatedPull.head, { repo: { full_name: repository } });
  const head = `ai/issue-${ticket.number}`;
  forge.commitOn(head, 'main', { 'e2e/red.marker': 'broken' });
  const pull = forge.openPull(head, 'red', ticket.number);
  Object.assign(pull.head, { repo: { full_name: repository } });
  forge.mergePull(pull.number);
  forge.reopenIssue(repository, ticket.number);
  const revert = `ai/revert-${pull.number}`;
  forge.commitOn(revert, 'main', {});
  Object.assign(forge.openPull(revert, 'revert', ticket.number).head, { repo: { full_name: repository } });
  forge.commitOn(`ai/issue-${older.number}`, baseline, {});
  const initial = new JobStore(file);
  const running = {
    runId, version: '1', repository, trigger: 'manual' as const, started: Date.now(),
    firstTicket: ticket.number, defaultBranch: 'main', startTree: baseline, scenario: 'revert-on-red',
  };
  initial.ledgerMeta.e2e = { running };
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
  const unrelatedJob = { ...initial.list(true).find((job) => job.status === 'queued')!,
    key: `${repository}#${unrelated.number}:queued`,
  };
  unrelatedJob.event = { ...unrelatedJob.event, issue: { ...unrelatedJob.event.issue!, number: unrelated.number } };
  initial.add(unrelatedJob);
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
    return { jobs, dispatcher, controller: new E2eController({
      config, jobs, forge: forge as unknown as Forge, version: '1', logger: console,
      notifier: { wants: () => false, notify() {} },
      scenarios: [{ name: 'replacement', title: 'Replacement', description: '', experimental: false, precondition: null,
        steps: [{ do: 'ticket', as: 'ticket', title: 'Replacement ticket', body: 'Replacement', label: 'ai:ready' }],
      }],
      quiesce: (repo, tickets, pulls) => dispatcher.quiesceE2eJobs(repo, tickets, pulls),
    }) };
  };
  const first = await restart();
  forge.progress = (_: FakeForge, action: string) => {
    if (action !== 'compare') return;
    assert.equal(executionStatus, 'paused');
    assert.ok(first.jobs.list(true).filter((job) => job.key !== unrelatedJob.key).every((job) => job.status !== 'running' && job.status !== 'queued'));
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
  assert.equal(unrelated.state, 'open');
  assert.equal(unrelatedPull.state, 'open');
  assert.ok(forge.branchTip(repository, unrelatedHead));
  assert.equal(second.jobs.list(true).find((job) => job.key === unrelatedJob.key)?.status, 'queued');
  assert.equal(forge.branchTip(repository, head) !== null, false);
  assert.equal(forge.branchTip(repository, revert) !== null, false);
  assert.equal(forge.branchTip(repository, `ai/issue-${older.number}`) !== null, true);
  const interrupted = second.controller.state()?.interrupted;
  assert.equal(interrupted?.scenario, 'revert-on-red');
  const server = createApp(config, new DeliveryStore(join(dir, 'deliveries.json')), send, console,
    second.dispatcher, second.controller);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { Authorization: `Bearer ${statusToken}` };
  for (const route of ['/status', '/status.json']) {
    assert.equal((await fetch(base + route)).status, 401);
  }
  const html = await fetch(base + '/status', { headers });
  assert.equal(html.status, 200);
  assert.match(await html.text(), /Interrupted suite: version 1, trigger manual, scenario revert-on-red/);
  const json = await fetch(base + '/status.json', { headers });
  assert.equal(json.status, 200);
  assert.deepEqual(((await json.json()) as { e2e: { interrupted: unknown } }).e2e.interrupted, interrupted);

  const restored = forge.branchTip(repository, 'main');
  let replacementWrites = 0;
  forge.progress = (_: FakeForge, action: string) => {
    if (action !== 'createIssue') return;
    replacementWrites++;
    assert.equal(second.jobs.meta.e2e?.running?.startTree, restored);
    assert.deepEqual(forge.snapshotOf('main'), forge.snapshotOf(baseline));
  };
  second.controller.replaceInterrupted();
  assert.ok(second.controller.state()?.running);
  while (second.controller.state()?.running && !t.signal.aborted) await setImmediate();
  assert.equal(replacementWrites, 1);
  assert.equal(second.jobs.meta.e2e?.results?.[0]?.ok, true);
  const replacement = forge.listIssues(repository, { state: 'all', limit: 50, page: 1 }).find((issue) => issue.title === 'Replacement ticket');
  assert.match(replacement?.body ?? '', /<!-- forgehands-e2e:[0-9a-f-]{36} -->/);

  const third = await restart();
  assert.equal(third.jobs.meta.e2e?.version, '1');
  await third.controller.recoverInterrupted();
  third.controller.replaceInterrupted();
  assert.equal(third.controller.state()?.running, null);
  assert.equal(replacementWrites, 1);
});
