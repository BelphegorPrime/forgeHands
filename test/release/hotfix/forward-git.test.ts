import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Dispatcher } from '../../../src/agent/dispatch.ts';
import { loadConfig } from '../../../src/config.ts';
import { ForgejoForge, forgejoTransport } from '../../../src/forge/forgejo/index.ts';
import { forgejoOn, hotfixForgeOn } from '../../helpers/hotfix-forge.ts';
import { createForgejoHotfixForwardWriter } from '../../../src/release/hotfix/forward-forgejo.ts';
import { createForgejoHotfixForwardGit, createLocalHotfixForwardGit } from '../../../src/release/hotfix/forward-git.ts';
import { forwardConfirmedHotfix } from '../../../src/release/hotfix/forward-handoff.ts';
import { prepareHotfixForwardPort } from '../../../src/release/hotfix/forward-port.ts';
import { createForgejoHotfixPublicationReader } from '../../../src/release/hotfix/publication-forgejo.ts';
import { forwardRecordedHotfix, recordConfirmedHotfixSettlement } from '../../../src/release/hotfix/settlement.ts';
import { withHotfixStageEvidence } from '../../../src/release/hotfix/stage-evidence.ts';
import { createApp } from '../../../src/server/app.ts';
import { DeliveryStore } from '../../../src/store/deliveries.ts';
import { JobStore } from '../../../src/store/jobs.ts';
import { signPayload } from '../../../src/webhook/security.ts';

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
    remoteDirectory,
    repository,
    verifiedMerge,
    plan,
    writer: createLocalHotfixForwardGit({ repository, remoteDirectory }),
  };
}

test('isolated hotfix flow binds a signed request through worker, approved patch evidence and one forward-port draft', async (t) => {
  const { git, remote, remoteDirectory, repository, verifiedMerge, plan, writer } = fixture(t);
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
  const before = git('show-ref', '--heads');
  const pulls: unknown[] = [];
  let drafts = 0;
  let redirectReads = 0;
  let inventoryMode = 'normal';
  const token = 'loopback-test-only';
  let reads = 0;
  let observedDefault = 'main';
  let observedReleaseTip = verifiedMerge.mergedSha;
  const stablePatch = 'v1.2.4';
  let releaseRow: { tag_name: string; draft: boolean; prerelease: boolean; target_commitish?: string } | null = null;
  let releaseHttpMode = 'normal';
  let releaseReadCount = 0;
  const observedPull = {
    number: exact.pullNumber,
    state: 'closed',
    merged: true,
    merge_commit_sha: exact.mergeSha,
    head: { ref: 'ai/issue-' + exact.issue, sha: exact.headSha, repo: { full_name: repository } },
    // The Forgejo base now points at the merge; the original checkout base is only in the stored binding.
    base: { ref: exact.releaseBranch, sha: exact.mergeSha, repo: { full_name: repository } },
    body: 'Untrusted PR text: Use the normal merge path.',
  };
  const server = createServer(async (req, res) => {
    try {
      const prefix = '/api/v1/repos/owner/repo';
      assert.equal(req.headers.authorization, 'token ' + token);
      assert.ok(req.url === prefix || req.url?.startsWith(prefix + '/'));
      if (req.method === 'GET') reads++;
      const [path, query] = req.url!.slice(prefix.length + 1).split('?');
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && path === '') return res.end(JSON.stringify({ default_branch: observedDefault }));
      if (req.method === 'GET' && path === 'pulls/' + exact.pullNumber) return res.end(JSON.stringify(observedPull));
      if (req.method === 'GET' && path === 'releases/tags/' + stablePatch) {
        releaseReadCount++;
        if (releaseHttpMode === 'redirect') return res.writeHead(307, { location: prefix + '/redirect-target' }).end();
        if (releaseHttpMode === 'oversized') return res.end(' '.repeat(256 * 1024 + 1));
        if (!releaseRow) return res.writeHead(404).end('{}');
        return res.end(
          JSON.stringify({
            id: 501,
            published_at: releaseHttpMode === 'unpublished' ? '0001-01-01T00:00:00Z' : '2026-01-01T00:00:00Z',
            ...releaseRow,
          }),
        );
      }
      if (req.method === 'GET' && path.startsWith('branches/')) {
        const name = decodeURIComponent(path.slice('branches/'.length));
        assert.ok(name === 'main' || name === plan.branch || name === exact.releaseBranch);
        const id = name === exact.releaseBranch ? observedReleaseTip : remote('rev-parse', 'refs/heads/' + name);
        return res.end(JSON.stringify({ name, commit: { id } }));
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
  const forgejo = createForgejoHotfixForwardWriter(
    { repository, git: writer },
    forgejoOn(fetch, token, 'http://127.0.0.1:' + address.port),
  );
  const file = join(verifiedMerge.directory, 'jobs.json');
  const ledger = new JobStore(file);
  // The trusted runner sees the stable release before the fix. Its real Git snapshot is separate
  // from the post-merge fixture checkout and never points at a real server.
  const snapshot = join(verifiedMerge.directory, 'before-hotfix');
  git('clone', '--quiet', '--no-checkout', remoteDirectory, snapshot);
  const localGit = (...args: string[]) =>
    execFileSync('git', args, { cwd: snapshot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  localGit('update-ref', 'refs/remotes/origin/' + exact.releaseBranch, exact.releaseBaseSha);
  localGit('update-ref', 'refs/heads/' + exact.releaseBranch, exact.releaseBaseSha);
  localGit('tag', 'v1.2.3', exact.releaseBaseSha);
  const now = Date.now();
  const signingSecret = 'isolated-local-webhook-signature';
  const config = loadConfig({
    FORGE_WEBHOOK_SECRET: signingSecret,
    FORGE_URL: 'https://forgejo.fixture.invalid',
    FORGE_TOKEN: 'synthetic-forge-token',
    OPENHANDS_API_URL: 'http://worker.fixture.invalid',
    OPENHANDS_API_KEY: 'synthetic-worker-token',
    ALLOWED_REPOS: repository,
    ALLOWED_SENDERS: 'marcel',
    HUMAN_LOGIN: 'marcel',
    DATA_FILE: join(verifiedMerge.directory, 'deliveries.json'),
    FORGEJO_HOTFIX_HOLD_FROM: new Date(now - 60_000).toISOString(),
    FORGEJO_HOTFIX_STAGE_FROM: new Date(now - 30_000).toISOString(),
    FORGEJO_HOTFIX_STAGE_ROUTE: 'ai:ready',
    RELEASE_REPOS: JSON.stringify({ [repository]: {} }),
    LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: '22222222-2222-4222-8222-222222222222' } }),
  });
  assert.equal(config.mode, 'direct');
  mkdirSync(config.dataFile + '.hotfix-holds', { mode: 0o700 });
  const workerCalls: string[] = [];
  const dispatch = new Dispatcher(
    config,
    ledger,
    async (target, request) => {
      const url = new URL(String(target));
      assert.equal(url.origin, 'http://worker.fixture.invalid');
      assert.equal(url.pathname, '/api/conversations');
      assert.equal(request?.method, 'POST');
      const payload = JSON.parse(String(request?.body));
      workerCalls.push(payload.initial_message.content[0].text);
      return Response.json({ id: 'isolated-hotfix-conversation' }, { status: 201 });
    },
    { error() {}, log() {} },
    () => now,
  );
  dispatch.forge.getIssue = async (target, number) => {
    assert.equal(target, repository);
    assert.equal(number, exact.issue);
    return { number, title: 'Fix', body: 'Base: main is not trusted', state: 'open', labels: [] };
  };
  dispatch.forge.getRepository = async () => ({ default_branch: 'main' });
  dispatch.forge.branchTip = async (target, ref) => {
    assert.equal(target, repository);
    assert.equal(ref, exact.releaseBranch);
    return localGit('rev-parse', 'refs/remotes/origin/' + ref);
  };
  dispatch.openDependencies = async () => [];
  let verifiedPublished = false;
  let lookedUp = 0;
  let snapshotDirectory = '';
  const intake = createApp(
    config,
    new DeliveryStore(config.dataFile),
    async () => assert.fail('unexpected intake transport'),
    undefined,
    dispatch,
    null,
    (request, use) => {
      const releaseSend: typeof fetch = async (target) => {
        assert.equal(new URL(String(target)).pathname, '/api/v1/repos/' + repository + '/releases/tags/v1.2.3');
        lookedUp++;
        if (!verifiedPublished) return new Response(null, { status: 404 });
        return Response.json({
          id: 7,
          tag_name: 'v1.2.3',
          draft: false,
          prerelease: false,
          published_at: '2026-01-01T00:00:00Z',
          target_commitish: exact.releaseBaseSha,
        });
      };
      return withHotfixStageEvidence(
        {
          ...request,
          origin: 'http://127.0.0.1:12345',
          forge: hotfixForgeOn(releaseSend, 'fixture-only', 'http://127.0.0.1:12345'),
        },
        (evidence) => {
          snapshotDirectory = evidence.directory;
          return use(evidence);
        },
        { remote: snapshot },
      );
    },
  );
  await new Promise<void>((resolve) => intake.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => intake.close(() => resolve())));
  const intakeAddress = intake.address();
  assert.ok(intakeAddress && typeof intakeAddress !== 'string');
  const input = {
    repository,
    issue: exact.issue,
    commentId: 31,
    evidence: {
      repository,
      directory: snapshot,
      refsComplete: true,
      releases: [{ tag: 'v1.2.3', commitSha: exact.releaseBaseSha, published: true }],
    },
  };
  assert.deepEqual(await dispatch.stageHeldHotfix(input, 'ai:ready'), { status: 'unverified' });
  const signedBody = JSON.stringify({
    action: 'created',
    repository: { full_name: repository },
    issue: { number: exact.issue, state: 'open', body: 'Base: main' },
    sender: { login: 'marcel' },
    comment: {
      id: input.commentId,
      body: '/forgehands hotfix ' + exact.releaseBranch,
      created_at: new Date(now - 1000).toISOString(),
      user: { login: 'marcel' },
    },
  });
  const post = (signature: string, delivery: string) =>
    fetch('http://127.0.0.1:' + intakeAddress.port + '/webhooks/forgejo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-event': 'issue_comment',
        'x-forgejo-signature': signature,
        'x-gitea-delivery': delivery,
      },
      body: signedBody,
    });
  assert.equal((await post('incorrect', 'bad-signature')).status, 401);
  assert.deepEqual(ledger.list(), []);
  assert.equal(lookedUp, 0);
  const signature = signPayload(signingSecret, Buffer.from(signedBody));
  const held = await post(signature, 'hotfix-order');
  assert.equal(held.status, 202);
  assert.match(await held.text(), /"staging":"unverified"/);
  assert.equal(lookedUp, 1);
  assert.deepEqual(ledger.list(), []);
  verifiedPublished = true;
  const accepted = await post(signature, 'hotfix-order-retry');
  assert.equal(accepted.status, 200);
  assert.match(await accepted.text(), /"staging":"staged"/);
  assert.ok(snapshotDirectory);
  assert.throws(() => statSync(snapshotDirectory), /ENOENT/);
  const duplicate = await post(signature, 'hotfix-order-duplicate');
  assert.equal(duplicate.status, 200);
  assert.match(await duplicate.text(), /"staging":"duplicate"/);
  assert.equal(ledger.list().length, 1);
  assert.equal(workerCalls.length, 0);
  const [job] = ledger.list();
  assert.ok(job);
  assert.equal(job.hotfixWorker?.nextVersion, '1.2.4');
  assert.equal(await dispatch.scheduler.startJob(job, now), true);
  assert.equal(workerCalls.length, 1);
  assert.match(workerCalls[0], /release\/1\.2 at verified commit/);
  assert.ok(workerCalls[0].includes(exact.releaseBaseSha));
  // The provider and the human's maintenance-branch merge are fixture boundaries; no live writes.
  job.status = 'done';
  await ledger.persist();
  const restartedLedger = new JobStore(file);
  await restartedLedger.load();
  const releaseEvidence = {
    operator: 'marcel',
    approval: { ...exact, confirmed: true, confirmedBy: 'marcel' },
    required,
    checks: required.map((check) => ({ ...check, commitSha: exact.mergeSha, conclusion: 'success' })),
  };
  const handoff = {
    repository,
    issue: exact.issue,
    pullNumber: exact.pullNumber,
    directory: verifiedMerge.directory,
    enabled: true,
    dryRun: false,
    ledger: restartedLedger,
    releaseEvidence,
    forge: new ForgejoForge(
      forgejoTransport(
        {
          forgeAccess: { url: 'http://127.0.0.1:' + address.port, token },
          timeoutMs: 3000,
          dryRun: false,
          dryRunRepos: new Set(),
        },
        fetch,
      ),
    ),
    writer: forgejo,
  };

  const disabled = { status: 'blocked', reason: 'forward_port_not_enabled' };
  assert.deepEqual(await forwardConfirmedHotfix({ ...handoff, enabled: false }), disabled);
  assert.deepEqual(await forwardConfirmedHotfix({ ...handoff, dryRun: true }), disabled);
  const unverified = { status: 'blocked', reason: 'forward_port_worker_unverified' };
  assert.deepEqual(await forwardConfirmedHotfix({ ...handoff, ledger: { list: () => [] } }), unverified);
  assert.deepEqual(await forwardConfirmedHotfix({ ...handoff, ledger: { list: () => [job, job] } }), unverified);
  assert.deepEqual(
    await forwardConfirmedHotfix({
      ...handoff,
      releaseEvidence: { ...releaseEvidence, approval: { ...releaseEvidence.approval, pullNumber: 99 } },
    }),
    { status: 'blocked', reason: 'forward_port_not_confirmed' },
  );
  assert.equal(reads, 0);

  const unverifiableMerge = { status: 'blocked', reason: 'forward_port_merge_unverified' };
  observedPull.head.repo.full_name = 'other/repo';
  assert.deepEqual(await forwardConfirmedHotfix(handoff), unverifiableMerge);
  observedPull.head.repo.full_name = repository;
  observedPull.base.ref = 'main';
  assert.deepEqual(await forwardConfirmedHotfix(handoff), unverifiableMerge);
  observedPull.base.ref = exact.releaseBranch;
  observedPull.base.repo.full_name = 'other/repo';
  assert.deepEqual(await forwardConfirmedHotfix(handoff), unverifiableMerge);
  observedPull.base.repo.full_name = repository;
  observedDefault = exact.releaseBranch;
  assert.deepEqual(await forwardConfirmedHotfix(handoff), {
    status: 'blocked',
    reason: 'forward_port_refs_unverified',
  });
  observedDefault = 'main';
  observedReleaseTip = exact.releaseBaseSha;
  assert.deepEqual(await forwardConfirmedHotfix(handoff), { status: 'blocked', reason: 'forward_port_refs_changed' });
  observedReleaseTip = exact.mergeSha;
  assert.deepEqual(
    await forwardConfirmedHotfix({
      ...handoff,
      releaseEvidence: {
        ...releaseEvidence,
        checks: [{ ...releaseEvidence.checks[0], commitSha: exact.releaseBaseSha }],
      },
    }),
    { status: 'blocked', reason: 'forward_port_ci_not_green' },
  );
  assert.equal(drafts, 0);
  assert.equal(remote('for-each-ref', '--format=%(refname)', 'refs/heads/ai/'), '');
  const settlementsDirectory = join(verifiedMerge.directory, 'settlements');
  mkdirSync(settlementsDirectory, { mode: 0o700 });
  let checkRuns: unknown = releaseEvidence.checks;
  const settlement = {
    ...handoff,
    settlementsDirectory,
    operator: releaseEvidence.operator,
    required: releaseEvidence.required,
    readPublishedPatch: createForgejoHotfixPublicationReader(
      {
        origin: 'http://127.0.0.1:' + address.port,
        repository,
        token,
        testLocalRemote: remoteDirectory,
      },
      hotfixForgeOn(fetch, token, 'http://127.0.0.1:' + address.port),
    ),
    readChecks: async (target: string, commit: string) => {
      assert.equal(target, repository);
      assert.equal(commit, exact.mergeSha);
      return checkRuns;
    },
  };
  const confirmation = {
    ...settlement,
    readOperatorApproval: async (target: string, issue: number, pullNumber: number) => {
      assert.deepEqual([target, issue, pullNumber], [repository, exact.issue, exact.pullNumber]);
      return releaseEvidence.approval;
    },
  };
  const settlementUnavailable = { status: 'blocked', reason: 'hotfix_settlement_unavailable' };
  const settlementDisabled = { status: 'blocked', reason: 'hotfix_settlement_not_enabled' };
  const ciBlocked = { status: 'blocked', reason: 'hotfix_settlement_ci_not_green' };
  assert.deepEqual(await forwardRecordedHotfix(settlement), settlementUnavailable);
  assert.deepEqual(await recordConfirmedHotfixSettlement({ ...confirmation, dryRun: true }), settlementDisabled);
  assert.deepEqual(await forwardRecordedHotfix({ ...settlement, enabled: false }), settlementDisabled);
  assert.deepEqual(
    await recordConfirmedHotfixSettlement({
      ...confirmation,
      readOperatorApproval: async () => ({ ...releaseEvidence.approval, confirmedBy: 'not-the-operator' }),
    }),
    { status: 'blocked', reason: 'hotfix_settlement_approval_unverified' },
  );
  observedPull.merge_commit_sha = exact.releaseBaseSha;
  assert.deepEqual(await recordConfirmedHotfixSettlement(confirmation), {
    status: 'blocked',
    reason: 'hotfix_settlement_merge_unverified',
  });
  observedPull.merge_commit_sha = exact.mergeSha;
  observedPull.base.repo.full_name = 'other/repo';
  assert.deepEqual(await recordConfirmedHotfixSettlement(confirmation), {
    status: 'blocked',
    reason: 'hotfix_settlement_merge_unverified',
  });
  observedPull.base.repo.full_name = repository;
  checkRuns = [...releaseEvidence.checks, ...releaseEvidence.checks];
  assert.deepEqual(await recordConfirmedHotfixSettlement(confirmation), ciBlocked);
  assert.deepEqual(readdirSync(settlementsDirectory), []);
  checkRuns = releaseEvidence.checks;
  const firstWrites = await Promise.all([
    recordConfirmedHotfixSettlement(confirmation),
    recordConfirmedHotfixSettlement(confirmation),
  ]);
  assert.deepEqual(firstWrites.map((entry) => entry.status).sort(), ['already_recorded', 'recorded']);
  const [fileName, extra] = readdirSync(settlementsDirectory);
  assert.match(fileName, /^[a-f0-9]{64}\.json$/);
  assert.equal(extra, undefined);
  const slot = join(settlementsDirectory, fileName);
  assert.equal(statSync(slot).mode & 0o777, 0o600);
  chmodSync(slot, 0o644);
  assert.deepEqual(await forwardRecordedHotfix(settlement), settlementUnavailable);
  chmodSync(slot, 0o600);

  const publicationBlocked = { status: 'blocked', reason: 'hotfix_settlement_patch_not_published' };
  assert.deepEqual(await forwardRecordedHotfix(settlement), publicationBlocked);
  const witnessReads = releaseReadCount;
  await assert.rejects(settlement.readPublishedPatch('other/repo', stablePatch), /evidence_unavailable/);
  await assert.rejects(settlement.readPublishedPatch(repository, stablePatch + '-rc.1'), /evidence_unavailable/);
  assert.equal(releaseReadCount, witnessReads);
  releaseRow = { tag_name: stablePatch, draft: false, prerelease: false };
  assert.deepEqual(await forwardRecordedHotfix(settlement), settlementUnavailable, 'publication without a remote ref');
  // A published release object is insufficient if the independently peeled tag resolves to another commit.
  remote('update-ref', 'refs/tags/' + stablePatch, exact.releaseBaseSha);
  releaseRow = { tag_name: stablePatch, draft: false, prerelease: false };
  assert.deepEqual(await forwardRecordedHotfix(settlement), publicationBlocked);
  remote('update-ref', '-d', 'refs/tags/' + stablePatch, exact.releaseBaseSha);
  git('tag', '-a', stablePatch, '-m', 'stable published patch', exact.mergeSha);
  git('push', '-q', 'origin', 'refs/tags/' + stablePatch);
  releaseRow = { tag_name: stablePatch, draft: true, prerelease: false };
  assert.deepEqual(await forwardRecordedHotfix(settlement), publicationBlocked);
  releaseRow = { tag_name: stablePatch, draft: false, prerelease: true };
  assert.deepEqual(await forwardRecordedHotfix(settlement), publicationBlocked);
  releaseRow = { tag_name: 'v1.2.5', draft: false, prerelease: false };
  assert.deepEqual(await forwardRecordedHotfix(settlement), publicationBlocked);
  releaseRow = { tag_name: stablePatch, draft: false, prerelease: false, target_commitish: exact.releaseBaseSha };
  assert.deepEqual(await forwardRecordedHotfix(settlement), publicationBlocked);
  releaseRow.target_commitish = exact.mergeSha;
  for (const mode of ['unpublished', 'redirect', 'oversized']) {
    releaseHttpMode = mode;
    assert.equal((await forwardRecordedHotfix(settlement)).status, 'blocked', mode);
  }
  releaseHttpMode = 'normal';
  assert.equal(redirectReads, 0);

  const changedPolicy = [{ ...releaseEvidence.required[0], name: 'another CI check' }];
  checkRuns = [{ ...releaseEvidence.checks[0], conclusion: 'failure' }];
  assert.deepEqual(await forwardRecordedHotfix(settlement), ciBlocked);
  assert.deepEqual(await forwardRecordedHotfix({ ...settlement, required: changedPolicy }), settlementUnavailable);
  checkRuns = [{ ...releaseEvidence.checks[0], name: 'another CI check' }];
  assert.deepEqual(await recordConfirmedHotfixSettlement({ ...confirmation, required: changedPolicy }), {
    status: 'blocked',
    reason: 'hotfix_settlement_conflict',
  });
  assert.equal(drafts, 0);
  assert.equal(remote('for-each-ref', '--format=%(refname)', 'refs/heads/ai/'), '');
  checkRuns = releaseEvidence.checks;
  assert.deepEqual(await forwardRecordedHotfix(settlement), { status: 'proposed', pullNumber: 123 });
  const head = remote('rev-parse', branch);
  assert.equal(remote('show', '-s', '--format=%P', head), verifiedMerge.defaultSha);
  assert.equal(remote('rev-parse', head + ':bug.bin'), remote('rev-parse', verifiedMerge.mergedSha + ':bug.bin'));
  assert.equal(remote('show', head + ':main.txt'), 'independent main change');
  assert.deepEqual(remote('diff', '--name-only', verifiedMerge.defaultSha, head).split('\n'), ['bug.bin']);
  assert.throws(() => remote('show', verifiedMerge.mergedSha + ':main.txt'), /Command failed/);
  assert.deepEqual(await forwardRecordedHotfix(settlement), { status: 'already_proposed', pullNumber: 123 });
  const stored = pulls[0] as { state: string; draft: boolean; head: { repo: { full_name: string } } };
  stored.state = 'closed';
  assert.deepEqual(await forwardRecordedHotfix(settlement), { status: 'already_proposed', pullNumber: 123 });
  stored.draft = false;
  assert.equal((await forwardConfirmedHotfix(handoff)).status, 'blocked');
  stored.draft = true;
  stored.head.repo.full_name = 'other/repo';
  assert.equal((await forwardConfirmedHotfix(handoff)).status, 'blocked');
  stored.head.repo.full_name = repository;
  for (const mode of ['missing-count', 'truncated', 'oversized', 'redirect']) {
    inventoryMode = mode;
    assert.equal((await forwardConfirmedHotfix(handoff)).status, 'blocked', mode);
  }
  assert.equal(redirectReads, 0);
  await assert.rejects(forgejo.find('other/repo', plan.branch), /evidence_unavailable/);
  assert.equal(drafts, 1);
  assert.equal(git('show-ref', '--heads'), before);
  assert.equal(remote('rev-parse', 'refs/heads/main'), verifiedMerge.defaultSha);
  assert.equal(remote('rev-parse', 'refs/heads/release/1.2'), verifiedMerge.mergedSha);
  assert.deepEqual(remote('for-each-ref', '--format=%(refname)').split('\n'), [
    branch,
    'refs/heads/main',
    'refs/heads/release/1.2',
    'refs/tags/' + stablePatch,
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
test('protected forward Git adapter accepts only ForgeHands, master and a new exact forward branch', async (t) => {
  const { remote, remoteDirectory, verifiedMerge, plan } = fixture(t);
  const repository = 'marcel/forgehands';
  const options = {
    origin: 'https://git.szb.marcel.codes',
    repository,
    token: 'forward-only-test',
    testLocalRemote: remoteDirectory,
  };
  assert.throws(() => createForgejoHotfixForwardGit({ ...options, repository: '../forgehands' }), /invalid/);
  assert.throws(() => createForgejoHotfixForwardGit({ ...options, origin: 'https://git.example/path' }), /invalid/);
  assert.throws(() => createForgejoHotfixForwardGit({ ...options, token: 'secret\nredirect' }), /invalid/);
  assert.throws(() => createForgejoHotfixForwardGit({ ...options, testLocalRemote: 'relative' }), /invalid/);
  remote('update-ref', 'refs/heads/master', verifiedMerge.defaultSha);
  remote('tag', 'test-untouched', verifiedMerge.mergedSha);
  const writer = createForgejoHotfixForwardGit(options);
  await assert.rejects(writer.defaultTip('another/forgehands', 'master'), /repository mismatch/);
  await assert.rejects(writer.defaultTip(repository, 'main'), /invalid forward-port destination/);
  assert.equal(await writer.defaultTip(repository, 'master'), verifiedMerge.defaultSha);

  const safe = { ...plan, destination: 'master' };
  const branch = 'refs/heads/' + plan.branch;
  const before = remote('show-ref');
  await assert.rejects(writer.ensureBranch(repository, { ...safe, branch: 'release/1.2' }, true), /invalid/);
  await assert.rejects(writer.ensureBranch(repository, { ...safe, destination: 'main' }, true), /invalid/);
  await assert.rejects(writer.ensureBranch(repository, safe, false), /branch missing on replay/);
  assert.equal(remote('show-ref'), before);

  const sha = await writer.ensureBranch(repository, safe, true);
  assert.equal(remote('rev-parse', branch), sha);
  assert.equal(remote('rev-parse', sha + '^'), verifiedMerge.defaultSha);
  assert.equal(remote('show', sha + ':main.txt'), remote('show', 'refs/heads/master:main.txt'));
  assert.equal(await writer.ensureBranch(repository, safe, false), sha);
  assert.equal(
    remote('show-ref')
      .split('\n')
      .filter((entry) => !entry.endsWith(' ' + branch))
      .join('\n'),
    before,
  );
});
