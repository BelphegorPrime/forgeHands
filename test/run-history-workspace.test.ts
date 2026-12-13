import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { historyRepositoryDir, historyRoot, RunHistory } from '../src/agent/run-history.ts';

const repository = 'owner/hello';
const repositoryDir = historyRepositoryDir(repository);

async function fixture(t: TestContext): Promise<{
  workspaceRoot: string;
  source: string;
  history: RunHistory;
}> {
  const base = await mkdtemp(join(tmpdir(), 'run-history-workspace-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const jobsFile = join(base, 'jobs.json');
  const history = new RunHistory({
    jobsFile,
    api: async () => {
      throw new Error('publish must not call the API');
    },
    logger: { error: () => {} },
    secrets: () => [],
  });
  return { workspaceRoot: join(base, 'workspace'), source: join(historyRoot(jobsFile), repositoryDir), history };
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
