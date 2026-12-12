import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createForgejoHotfixForwardWriter } from '../src/release/hotfix-forward-forgejo.ts';
import { createLocalHotfixForwardGit } from '../src/release/hotfix-forward-git.ts';
import { prepareHotfixForwardPort } from '../src/release/hotfix-forward-port.ts';
import { proposeHotfixForwardPort } from '../src/release/hotfix-forward-pr.ts';

function fixture(t: { after: (callback: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'fh-forward-writer-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const remoteDirectory = join(directory, 'remote.git');
  const gitAt = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const git = (...args: string[]) => gitAt(directory, ...args);
  const remote = (...args: string[]) => gitAt(remoteDirectory, ...args);
  git('init', '-q', '--initial-branch=main');
  git('init', '-q', '--bare', remoteDirectory);
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  writeFileSync(join(directory, 'bug.bin'), Buffer.from([0, 1, 2]));
  git('add', 'bug.bin');
  git('commit', '-qm', 'stable base');
  const releaseBaseSha = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'release/1.2');
  writeFileSync(join(directory, 'bug.bin'), Buffer.from([0, 255, 128]));
  git('commit', '-qam', 'fix binary data');
  const mergedSha = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  writeFileSync(join(directory, 'main.txt'), 'independent main change\n');
  git('add', 'main.txt');
  git('commit', '-qm', 'advance main');
  const defaultSha = git('rev-parse', 'HEAD');
  git('remote', 'add', 'origin', remoteDirectory);
  git('push', '-q', 'origin', 'main', 'release/1.2');
  git('fetch', '-q', 'origin');
  const verifiedMerge = {
    directory,
    pullNumber: 16,
    releaseBranch: 'release/1.2',
    defaultBranch: 'main',
    releaseBaseSha,
    approvedHeadSha: mergedSha,
    mergedSha,
    defaultSha,
  };
  const plan = prepareHotfixForwardPort(verifiedMerge);
  if (plan.status !== 'planned') assert.fail(JSON.stringify(plan));
  const repository = 'owner/repo';
  return {
    git,
    remote,
    repository,
    verifiedMerge,
    plan,
    writer: createLocalHotfixForwardGit({ repository, remoteDirectory }),
  };
}

test('the proposal creates one exact-content branch in a disposable remote and proves it on replay', async (t) => {
  const { git, remote, repository, verifiedMerge, plan, writer } = fixture(t);
  const exact = {
    repository,
    issue: 101,
    pullNumber: verifiedMerge.pullNumber,
    releaseBranch: verifiedMerge.releaseBranch,
    releaseBaseSha: verifiedMerge.releaseBaseSha,
    headSha: verifiedMerge.approvedHeadSha,
    mergeSha: verifiedMerge.mergedSha,
  };
  const required = [{ source: 'fixture', name: 'CI' }];
  const branch = 'refs/heads/' + plan.branch;
  const before = git('show-ref');
  const pulls: unknown[] = [];
  let drafts = 0;
  let redirectReads = 0;
  let inventoryMode = 'normal';
  const token = 'loopback-test-only';
  const server = createServer(async (req, res) => {
    try {
      const prefix = '/api/v1/repos/owner/repo/';
      assert.equal(req.headers.authorization, 'token ' + token);
      assert.ok(req.url?.startsWith(prefix));
      const [path, query] = req.url!.slice(prefix.length).split('?');
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && path.startsWith('branches/')) {
        const name = decodeURIComponent(path.slice('branches/'.length));
        assert.ok(name === 'main' || name === plan.branch);
        return res.end(JSON.stringify({ name, commit: { id: remote('rev-parse', 'refs/heads/' + name) } }));
      }
      if (path === 'redirect-target') {
        redirectReads++;
        return res.end('[]');
      }
      assert.equal(path, 'pulls');
      if (req.method === 'GET') {
        assert.deepEqual(Object.fromEntries(new URLSearchParams(query)), {
          state: 'all',
          head: plan.branch,
          page: '1',
          limit: '50',
        });
        if (inventoryMode === 'redirect') {
          res.writeHead(307, { location: prefix + 'redirect-target' });
          return res.end();
        }
        if (inventoryMode !== 'missing-count') res.setHeader('x-total-count', pulls.length);
        if (inventoryMode === 'truncated') res.setHeader('link', '<http://127.0.0.1/next>; rel="next"');
        if (inventoryMode === 'oversized') return res.end(' '.repeat(1024 * 1024 + 1));
        return res.end(JSON.stringify(pulls));
      }
      assert.equal(req.method, 'POST');
      assert.equal(query, undefined);
      drafts++;
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.deepEqual(Object.keys(input), ['head', 'base', 'title', 'body']);
      assert.equal(input.head, plan.branch);
      assert.equal(input.base, plan.destination);
      assert.equal(input.title, 'WIP: Forward-port hotfix #16');
      assert.doesNotMatch(input.body, /closes #/i);
      pulls.push({
        number: 123,
        head: { ref: input.head, sha: remote('rev-parse', branch), repo: { full_name: repository } },
        base: { ref: input.base, repo: { full_name: repository } },
        title: input.title,
        body: input.body,
        state: 'open',
        draft: true,
      });
      // Simulate Forgejo storing the draft but the caller never receiving the create response.
      res.destroy();
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const forgejo = createForgejoHotfixForwardWriter({
    origin: 'http://127.0.0.1:' + address.port,
    repository,
    token,
    git: writer,
  });
  const proposal = {
    repository,
    issue: exact.issue,
    verifiedMerge,
    evidence: {
      operator: 'marcel',
      merge: { ...exact, merged: true },
      approval: { ...exact, confirmed: true, confirmedBy: 'marcel' },
      required,
      checks: required.map((check) => ({ ...check, commitSha: exact.mergeSha, conclusion: 'success' })),
    },
    writer: forgejo,
  };
  assert.deepEqual(await proposeHotfixForwardPort(proposal), { status: 'proposed', pullNumber: 123 });
  const head = remote('rev-parse', branch);
  assert.equal(remote('show', '-s', '--format=%P', head), verifiedMerge.defaultSha);
  assert.equal(remote('rev-parse', head + ':bug.bin'), remote('rev-parse', verifiedMerge.mergedSha + ':bug.bin'));
  assert.equal(remote('show', head + ':main.txt'), 'independent main change');
  assert.deepEqual(await proposeHotfixForwardPort(proposal), { status: 'already_proposed', pullNumber: 123 });
  const stored = pulls[0] as { state: string; draft: boolean; head: { repo: { full_name: string } } };
  stored.state = 'closed';
  assert.deepEqual(await proposeHotfixForwardPort(proposal), { status: 'already_proposed', pullNumber: 123 });
  stored.draft = false;
  assert.equal((await proposeHotfixForwardPort(proposal)).status, 'blocked');
  stored.draft = true;
  stored.head.repo.full_name = 'other/repo';
  assert.equal((await proposeHotfixForwardPort(proposal)).status, 'blocked');
  stored.head.repo.full_name = repository;
  for (const mode of ['missing-count', 'truncated', 'oversized', 'redirect']) {
    inventoryMode = mode;
    assert.equal((await proposeHotfixForwardPort(proposal)).status, 'blocked', mode);
  }
  assert.equal(redirectReads, 0);
  await assert.rejects(forgejo.find('other/repo', plan.branch), /evidence_unavailable/);
  assert.equal(drafts, 1);
  assert.equal(git('show-ref'), before);
  assert.equal(remote('rev-parse', 'refs/heads/main'), verifiedMerge.defaultSha);
  assert.equal(remote('rev-parse', 'refs/heads/release/1.2'), verifiedMerge.mergedSha);
  assert.deepEqual(remote('for-each-ref', '--format=%(refname)').split('\n'), [
    branch,
    'refs/heads/main',
    'refs/heads/release/1.2',
  ]);
});

test('missing replay, a wrong repository and a moved default branch do not create a branch', async (t) => {
  const { git, remote, repository, plan, writer } = fixture(t);
  await assert.rejects(writer.ensureBranch(repository, plan, false), /missing on replay/);
  await assert.rejects(writer.ensureBranch('other/repo', plan, true), /repository mismatch/);
  git('commit', '-q', '--allow-empty', '-m', 'advance default again');
  git('push', '-q', 'origin', 'main');
  await assert.rejects(writer.ensureBranch(repository, plan, true), /destination changed/);
  assert.equal(remote('for-each-ref', '--format=%(refname)', 'refs/heads/ai/'), '');
});

test('a same-message but wrong-content branch is never reused or overwritten', async (t) => {
  const { git, remote, repository, plan, writer } = fixture(t);
  git('checkout', '-qb', plan.branch);
  git('commit', '-q', '--allow-empty', '-m', 'Forward-port hotfix ' + plan.sourceSha);
  git('push', '-q', 'origin', plan.branch);
  const head = git('rev-parse', 'HEAD');
  await assert.rejects(writer.ensureBranch(repository, plan, true), /content unverified/);
  assert.equal(remote('rev-parse', 'refs/heads/' + plan.branch), head);
});

test('the exact patch tree on the wrong parent is not proof of the branch', async (t) => {
  const { remote, repository, plan, writer } = fixture(t);
  const expected = await writer.ensureBranch(repository, plan, true);
  const tree = remote('rev-parse', expected + '^{tree}');
  const wrong = remote(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit-tree',
    tree,
    '-p',
    plan.sourceSha,
    '-m',
    'Forward-port hotfix ' + plan.sourceSha,
  );
  remote('update-ref', 'refs/heads/' + plan.branch, wrong, expected);
  await assert.rejects(writer.ensureBranch(repository, plan, false), /content unverified/);
  assert.equal(remote('rev-parse', 'refs/heads/' + plan.branch), wrong);
});
