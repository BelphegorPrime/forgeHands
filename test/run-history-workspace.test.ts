import { createDispatcher } from '#src/runtime/dispatcher.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { Dispatcher } from '#src/agent/dispatch.js';
import { workspaceName } from '#src/agent/prompt.js';
import { historyRepositoryDir, historyRoot, RunHistory } from '#src/agent/run-history.js';
import { Workspace } from '#src/agent/workspace.js';
import { loadConfig } from '#src/config.js';
import { JobStore } from '#src/store/jobs.js';
import type { DirectConfig, ForgeEvent } from '#src/types.js';

const repository = 'owner/hello';
const repositoryDir = historyRepositoryDir(repository);
const NOW = Date.parse('2026-11-18T12:00:00Z');
const HOUR = 3600000;
const DAY = 24 * HOUR;
const quietLog = { error() {} };

// The settings every fixture starts from; the cleanup makes no forge calls.
const baseEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  FORGE_WEBHOOK_SECRET: 'forgejo-test-secret-long-enough',
  OPENHANDS_API_URL: 'http://openhands:8000/',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  ALLOWED_REPOS: repository,
  LABEL_ROUTES: JSON.stringify({
    'ai:ready': { profile: '22222222-2222-4222-8222-222222222222', tier: 'free' },
  }),
  FORGE_TOKEN: 'tok',
  FORGE_URL: 'https://forge.example',
  ...extra,
});

const issueEvent = (number: number): ForgeEvent => ({
  type: 'issues.labeled',
  source: 'forgejo',
  label: 'ai:ready',
  delivery_id: 'delivery' + number,
  repository: { full_name: repository, clone_url: null, html_url: null, default_branch: 'main' },
  sender: { login: 'marcel' },
  issue: { number, title: 'Task ' + number, body: 'Do it', html_url: null, comments: 0, labels: ['ai:ready'] },
});

async function fixture(
  t: TestContext,
  extraEnv: Record<string, string> = {},
): Promise<{
  base: string;
  workspaceRoot: string;
  source: string;
  jobsFile: string;
  history: RunHistory;
  config: DirectConfig;
  jobs: JobStore;
}> {
  const base = await mkdtemp(join(tmpdir(), 'run-history-workspace-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const workspaceRoot = join(base, 'workspace');
  await mkdir(workspaceRoot, { recursive: true });
  const jobsFile = join(base, 'jobs.json');
  const history = new RunHistory({
    jobsFile,
    api: async () => {
      throw new Error('publish must not call the API');
    },
    logger: { error: () => {} },
    secrets: () => [],
  });
  const config = loadConfig(
    baseEnv({ DATA_FILE: join(base, 'deliveries.json'), WORKSPACE_CLEANUP_DIR: workspaceRoot, ...extraEnv }),
  ) as DirectConfig;
  const jobs = new JobStore(jobsFile);
  await jobs.load();
  return { base, workspaceRoot, source: join(historyRoot(jobsFile), repositoryDir), jobsFile, history, config, jobs };
}

const digest = (index: number, minutes: number) => ({
  name: 'conversation-' + createHash('sha256').update(String(index)).digest('hex') + '.md',
  body:
    '# Run history\n\n' +
    `    Repository: ${repository}\n` +
    `    Issue: #${index}\n` +
    `    Finished: ${new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString()}\n`,
});

async function put(source: string, issue: number, file: { name: string; body: string }): Promise<void> {
  const dir = join(source, String(issue));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, file.name), file.body);
}

async function putTicket(source: string, issue: number): Promise<void> {
  const dir = join(source, String(issue));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'ticket.json'), '{"version":1,"captured_at":"2026-01-01T00:00:00.000Z"}\n');
}

const target = (workspaceRoot: string, issue: number): string =>
  join(workspaceRoot, '.forgehands', 'history', repositoryDir, String(issue));

// A real Dispatcher (and so the real scheduler start path) with only the forge and OpenHands calls faked, in the style of
// test/run-history-parent.test.ts.
async function startFixture(t: TestContext, extraEnv: Record<string, string> = {}) {
  const base = await mkdtemp(join(tmpdir(), 'run-history-start-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const workspaceRoot = join(base, 'workspace');
  await mkdir(workspaceRoot, { recursive: true });
  const jobsFile = join(base, 'jobs.json');
  const store = join(historyRoot(jobsFile), repositoryDir);
  const errors: string[] = [];
  const seen = { posted: false, issue: [] as string[], root: [] as string[] };
  const send: typeof fetch = async (input, request) => {
    const { hostname, pathname } = new URL(input instanceof Request ? input.url : String(input));
    if (hostname === 'forge.example') {
      if (pathname.endsWith('/issues/26')) return Response.json({ number: 26, state: 'open', body: 'Parent' });
      if (pathname.endsWith('/issues/35')) return Response.json({ number: 35, state: 'open', body: 'Part of #26' });
      return Response.json([]);
    }
    if (pathname === '/api/conversations' && request?.method === 'POST') {
      seen.posted = true;
      seen.issue = await readdir(target(workspaceRoot, 35)).catch(() => []);
      seen.root = await readdir(join(target(workspaceRoot, 35), 'root')).catch(() => []);
      return Response.json({ id: 'conv-started' });
    }
    return Response.json({ execution_status: 'running' });
  };
  const config = loadConfig(
    baseEnv({
      DATA_FILE: join(base, 'deliveries.json'),
      TICKET_PREFLIGHT: '0',
      WORKSPACE_CLEANUP_DIR: workspaceRoot,
      RUN_HISTORY: '1',
      ...extraEnv,
    }),
  ) as DirectConfig;
  const jobs = new JobStore(jobsFile);
  await jobs.load();
  const dispatcher = createDispatcher(
    config,
    jobs,
    send,
    {
      error: (...args: unknown[]) => {
        errors.push(String(args[0]));
      },
    },
    () => NOW,
  );
  return {
    base,
    workspaceRoot,
    store,
    config,
    jobs,
    dispatcher,
    errors,
    seen,
    start: async (): Promise<void> => {
      const event = issueEvent(35);
      event.issue.body = 'Part of #26';
      assert.equal((await dispatcher.enqueue(event)).status, 'queued');
      await dispatcher.tick();
    },
  };
}

test('a start publishes the issue and root digests before the conversation is created', async (t) => {
  const f = await startFixture(t);
  const issueDigest = digest(35, 10);
  const rootDigest = digest(26, 20);
  await put(f.store, 35, issueDigest);
  await put(f.store, 26, rootDigest);

  await f.start();

  assert.ok(f.seen.posted, 'the conversation start is still made');
  assert.deepEqual(f.seen.issue.sort(), [issueDigest.name, 'root'].sort());
  assert.deepEqual(f.seen.root, [rootDigest.name]);
});

test('a start with RUN_HISTORY=0 leaves no workspace history', async (t) => {
  const f = await startFixture(t, { RUN_HISTORY: '0' });
  await put(f.store, 35, digest(35, 10));

  await f.start();

  assert.ok(f.seen.posted, 'the conversation start is still made');
  await assert.rejects(lstat(join(f.workspaceRoot, '.forgehands')), { code: 'ENOENT' });
});

test('a failed publish is logged and the conversation still starts', async (t) => {
  const f = await startFixture(t);
  await mkdir(join(f.workspaceRoot, '.forgehands', 'history'), { recursive: true });
  await writeFile(join(f.workspaceRoot, '.forgehands', 'history', repositoryDir), 'not a directory');

  await f.start();

  assert.ok(f.seen.posted, 'the conversation start is still made');
  assert.ok(
    f.errors.some((message) => message.startsWith('could not publish run history:')),
    'the publish failure is logged',
  );
});

test('publishes the issue digests and the root epic digests into their own directories', async (t) => {
  const { workspaceRoot, source, history } = await fixture(t);
  const issueDigest = digest(7, 10);
  const rootDigest = digest(3, 20);
  await put(source, 7, issueDigest);
  await putTicket(source, 7);
  await put(source, 3, rootDigest);
  await putTicket(source, 3);

  await history.publish({ workspaceRoot, repository, issue: 7, root: 3 });

  const issueTarget = target(workspaceRoot, 7);
  assert.deepEqual((await readdir(issueTarget)).sort(), [issueDigest.name, 'ticket.json', 'root'].sort());
  assert.deepEqual((await readdir(join(issueTarget, 'root'))).sort(), [rootDigest.name, 'ticket.json'].sort());
  assert.match(await readFile(join(issueTarget, issueDigest.name), 'utf8'), /Issue: #7/);
  assert.match(await readFile(join(issueTarget, 'root', rootDigest.name), 'utf8'), /Issue: #3/);
});

test('copies only the 20 newest digests of a source directory', async (t) => {
  const { workspaceRoot, source, history } = await fixture(t);
  const files = Array.from({ length: 25 }, (_, index) => digest(index, index));
  for (const file of files) await put(source, 7, file);

  await history.publish({ workspaceRoot, repository, issue: 7 });

  const copied = (await readdir(target(workspaceRoot, 7))).sort();
  assert.equal(copied.length, 20);
  assert.deepEqual(
    copied,
    files
      .slice(5)
      .map((file) => file.name)
      .sort(),
  );
});

test('a second publish replaces the directory and leaves no temporary or old entries', async (t) => {
  const { workspaceRoot, source, history } = await fixture(t);
  const kept = digest(1, 1);
  const removed = digest(2, 2);
  await put(source, 7, kept);
  await put(source, 7, removed);
  await history.publish({ workspaceRoot, repository, issue: 7 });
  assert.deepEqual((await readdir(target(workspaceRoot, 7))).sort(), [kept.name, removed.name].sort());

  await rm(join(source, '7', removed.name));
  await history.publish({ workspaceRoot, repository, issue: 7 });

  assert.deepEqual(await readdir(target(workspaceRoot, 7)), [kept.name]);
  assert.deepEqual(await readdir(join(workspaceRoot, '.forgehands', 'history', repositoryDir)), ['7']);
});

test('a missing source directory gives an empty target and no error', async (t) => {
  const { workspaceRoot, history } = await fixture(t);

  await history.publish({ workspaceRoot, repository, issue: 9 });

  assert.deepEqual(await readdir(target(workspaceRoot, 9)), []);
});

test('root equal to issue creates no root subdirectory', async (t) => {
  const { workspaceRoot, source, history } = await fixture(t);
  await put(source, 7, digest(7, 1));

  await history.publish({ workspaceRoot, repository, issue: 7, root: 7 });

  await assert.rejects(lstat(join(target(workspaceRoot, 7), 'root')), { code: 'ENOENT' });
});

test('a symlink in the store is not followed into the workspace copy', async (t) => {
  const { workspaceRoot, source, history } = await fixture(t);
  const outside = join(workspaceRoot, 'outside.md');
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(outside, '# Run history\n\n    Finished: 2026-01-01T00:00:00.000Z\n');
  const name = digest(1, 1).name;
  await mkdir(join(source, '7'), { recursive: true });
  await symlink(outside, join(source, '7', name));

  await history.publish({ workspaceRoot, repository, issue: 7 });

  assert.deepEqual(await readdir(target(workspaceRoot, 7)), []);
});

test('rejects an issue or root that is not a positive integer', async (t) => {
  const { workspaceRoot, history } = await fixture(t);
  for (const issue of [0, -1, 1.5]) {
    await assert.rejects(history.publish({ workspaceRoot, repository, issue }), /invalid history target/);
  }
  await assert.rejects(history.publish({ workspaceRoot, repository, issue: 7, root: 0 }), /invalid history target/);
});

test('cleanup removes an old finished run directory and leaves .forgehands alone', async (t) => {
  const { workspaceRoot, config, jobs } = await fixture(t);
  const event = issueEvent(5);
  jobs.add({
    key: 'owner/hello#5:ai:ready',
    label: 'ai:ready',
    event,
    status: 'done',
    created: NOW - 2 * DAY,
    finished: NOW - 13 * HOUR,
  });
  const runDir = join(workspaceRoot, workspaceName(event));
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, 'file.txt'), 'x');
  const historyCopy = join(workspaceRoot, '.forgehands', 'history', repositoryDir, '7');
  await mkdir(historyCopy, { recursive: true });
  await writeFile(join(historyCopy, 'digest.md'), '# Run history\n');

  const counts = await new Workspace(config, jobs, { now: () => NOW, logger: quietLog }).cleanup(NOW);

  assert.equal(counts.cleaned, 1);
  await assert.rejects(lstat(runDir), { code: 'ENOENT' });
  assert.match(await readFile(join(historyCopy, 'digest.md'), 'utf8'), /# Run history/);
});

test('pruneHistory removes an issue copy and its temporary siblings, not another issue', async (t) => {
  const { workspaceRoot, config, jobs } = await fixture(t);
  const parent = join(workspaceRoot, '.forgehands', 'history', repositoryDir);
  for (const name of ['7', '7.tmp-dead', '7.old-dead', '8']) {
    await mkdir(join(parent, name), { recursive: true });
    await writeFile(join(parent, name, 'digest.md'), '# Run history\n');
  }

  await new Workspace(config, jobs, { now: () => NOW, logger: quietLog }).pruneHistory(repository, 7);

  for (const name of ['7', '7.tmp-dead', '7.old-dead'])
    await assert.rejects(lstat(join(parent, name)), { code: 'ENOENT' });
  assert.match(await readFile(join(parent, '8', 'digest.md'), 'utf8'), /# Run history/);
});

test('pruneHistory removes nothing without a cleanup directory or in a dry run', async (t) => {
  const envs: Record<string, string>[] = [{ WORKSPACE_CLEANUP_DIR: '' }, { DRY_RUN: '1' }];
  for (const extraEnv of envs) {
    const { workspaceRoot, config, jobs } = await fixture(t, extraEnv);
    const historyCopy = join(workspaceRoot, '.forgehands', 'history', repositoryDir, '7');
    await mkdir(historyCopy, { recursive: true });
    await writeFile(join(historyCopy, 'digest.md'), '# Run history\n');

    await new Workspace(config, jobs, { now: () => NOW, logger: quietLog }).pruneHistory(repository, 7);

    assert.match(await readFile(join(historyCopy, 'digest.md'), 'utf8'), /# Run history/);
  }
});

test('pruneHistory leaves the ledger store under the history root', async (t) => {
  const { workspaceRoot, source, config, jobs } = await fixture(t);
  const store = join(source, '7');
  await mkdir(store, { recursive: true });
  await writeFile(join(store, 'conversation-abc.md'), '# Run history\n');
  await writeFile(join(store, 'ticket.json'), '{"version":1}\n');
  const historyCopy = join(workspaceRoot, '.forgehands', 'history', repositoryDir, '7');
  await mkdir(historyCopy, { recursive: true });
  await writeFile(join(historyCopy, 'conversation-abc.md'), '# Run history\n');

  await new Workspace(config, jobs, { now: () => NOW, logger: quietLog }).pruneHistory(repository, 7);

  await assert.rejects(lstat(historyCopy), { code: 'ENOENT' });
  assert.match(await readFile(join(store, 'conversation-abc.md'), 'utf8'), /# Run history/);
  assert.equal(await readFile(join(store, 'ticket.json'), 'utf8'), '{"version":1}\n');
});

