import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hotfixForgeOn } from '../../helpers/hotfix-forge.ts';
import { confirmHotfixDispatch } from '../../../src/release/hotfix/dispatch-tag.ts';
import { prepareVerifiedHotfixForwardPort } from '../../../src/release/hotfix/forward-port.ts';
import { createHotfixMetadataCommit } from '../../../src/release/hotfix/metadata-commit.ts';
import { planHotfixFromGit } from '../../../src/release/hotfix/patch-from-git.ts';
import { verifyHotfixPublicationCandidate } from '../../../src/release/hotfix/publication-gate.ts';
import { createHotfixStageGit } from '../../../src/release/hotfix/stage-git.ts';
import { stageHotfixMetadata } from '../../../src/release/hotfix/stage-metadata.ts';
import { encodeHotfixStageDispatch, readHotfixStageReceipt } from '../../../src/release/hotfix/stage-receipt.ts';
import type { PullRequest } from '../../../src/types/forge.ts';
import type { Json } from '../../../src/types.ts';
import { anchorHotfixStage } from '../../../tools/hotfix/anchor-stage.ts';
import { publishHotfix, recordHotfixImage } from '../../../tools/hotfix/publish.ts';

test('render the exact stable patch, prove the reviewed metadata and forward only the bugfix through real Git', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'forgehands-hotfix-metadata-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file: string, value: string) => writeFileSync(join(directory, file), value);
  const commit = (title: string) => {
    git('add', '-A');
    git('commit', '-qm', title);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '--initial-branch=master');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  write('package.json', JSON.stringify({ version: '1.2.3', scripts: { test: 'node --test' } }, null, 2) + '\n');
  write(
    'package-lock.json',
    JSON.stringify({ version: '1.2.3', packages: { '': { version: '1.2.3' } } }, null, 2) + '\n',
  );
  write('openapi.yaml', 'openapi: 3.2.0\ninfo:\n  version: 1.2.3\n');
  write('CHANGELOG.md', '# Changes\n\n## 1.2.3\n\n- Prior release.\n');
  mkdirSync(join(directory, '.forgejo/workflows'), { recursive: true });
  mkdirSync(join(directory, '.github/workflows'), { recursive: true });
  write('.forgejo/workflows/ci.yaml', 'name: ci\n');
  write('.forgejo/workflows/hotfix-stage-anchor.yaml', 'name: anchor\n');
  write('.github/workflows/ghcr.yml', 'name: image-ci\n');
  write('bug.txt', 'before\n');
  const baseSha = commit('stable base');
  git('tag', 'v1.2.3', baseSha);
  git('update-ref', 'refs/remotes/origin/release/1.2', baseSha);

  const unrelatedVersion = JSON.stringify({ version: '2.0.0-rc.3' }, null, 2) + '\n';
  write('package.json', unrelatedVersion);
  write('feature.txt', 'main only\n');
  const defaultSha = commit('new major development');
  git('update-ref', 'refs/remotes/origin/master', defaultSha);
  git('checkout', '-qb', 'worker-fix', baseSha);
  write('bug.txt', 'new behavior\n');
  commit('fix: correct the behavior');
  write('regression.txt', 'covers old behavior\n');
  const fixSha = commit('test: cover the regression');
  write('package.json', 'dirty checkout must be ignored\n');
  const binding = {
    origin: 'https://forge.example',
    repository: 'marcel/forgehands',
    issue: 16,
    commentId: 99,
    authorizedBy: 'marcel',
    branch: 'release/1.2',
    baseSha,
    baseTag: 'v1.2.3',
    nextVersion: '1.2.4',
  };
  const input = { directory, binding, fixSha, publishedBaseSha: baseSha };
  assert.deepEqual(planHotfixFromGit({ ...input, publishedBaseSha: defaultSha }), {
    status: 'blocked',
    reason: 'hotfix_unverified_patch_history',
  });
  const refs = git('show-ref');
  const plan = planHotfixFromGit(input);
  assert.equal(git('show-ref'), refs);
  assert.equal(git('status', '--porcelain'), 'M package.json');
  assert.equal(plan.status, 'planned');
  if (plan.status !== 'planned') assert.fail();
  assert.equal(plan.tag, 'v1.2.4');
  assert.match(plan.files['CHANGELOG.md'], /test: cover the regression/);
  assert.match(plan.files['CHANGELOG.md'], /fix: correct the behavior/);
  assert.doesNotMatch(plan.files['CHANGELOG.md'], /new major development/);
  assert.equal(JSON.parse(plan.files['package.json']).version, '1.2.4');

  const prepared = createHotfixMetadataCommit(input);
  assert.equal(prepared.status, 'prepared');
  if (prepared.status !== 'prepared') assert.fail();
  const reviewedSha = prepared.commit;
  assert.equal(git('rev-parse', reviewedSha + '^'), fixSha);
  assert.deepEqual(createHotfixMetadataCommit(input), prepared);
  assert.equal(git('show-ref'), refs);
  assert.equal(git('status', '--porcelain'), 'M package.json');
  assert.equal(git('rev-parse', 'HEAD'), fixSha);
  const remote = join(directory, '.git', 'stage-test.git');
  git('init', '-q', '--bare', remote);
  const remoteGit = (...args: string[]) => git('--git-dir=' + remote, ...args);
  const baseRef = 'refs/heads/' + binding.branch;
  const issueRef = 'refs/heads/ai/issue-16';
  const defaultRef = 'refs/heads/master';
  git('push', '-q', remote, baseSha + ':' + baseRef, fixSha + ':' + issueRef, defaultSha + ':' + defaultRef);
  const gitTransport = createHotfixStageGit({
    directory,
    origin: 'http://127.0.0.1:6789',
    repository: binding.repository,
    token: 'test-only',
    binding,
    testLocalRemote: remote,
  });
  await assert.rejects(gitTransport.advance(baseRef, baseSha, reviewedSha), /hotfix_stage_git_unverified/);
  await assert.rejects(gitTransport.advance(issueRef, baseSha, reviewedSha), /hotfix_stage_git_unverified/);
  await assert.rejects(gitTransport.readBranch(defaultRef), /hotfix_stage_git_unverified/);
  let target = 'master';
  let targetRepo = 'marcel/forgeHands';
  let advanceCalls = 0;
  let competingSha: string | undefined;
  const transport: Parameters<typeof stageHotfixMetadata>[0]['transport'] = {
    readBranch: gitTransport.readBranch,
    readPull: async (): Promise<PullRequest> => ({
      number: 16,
      title: 'Hotfix fixture',
      updated_at: '2026-12-12T23:48:00Z',
      state: 'open',
      merged: false,
      head: { ref: 'ai/issue-16', sha: remoteGit('rev-parse', issueRef), repo: { full_name: 'marcel/forgeHands' } },
      base: { ref: target, sha: remoteGit('rev-parse', baseRef), repo: { full_name: targetRepo } },
    }),
    advance: async (ref, expected, next) => {
      advanceCalls++;
      assert.equal(ref, issueRef);
      assert.equal(expected, fixSha);
      assert.equal(next, reviewedSha);
      if (competingSha) git('push', '-q', remote, competingSha + ':' + ref);
      await gitTransport.advance(ref, expected, next);
      throw new Error('test: transport disconnected after push');
    },
  };
  const receiptsDirectory = join(directory, '.git', 'stage-receipts');
  mkdirSync(receiptsDirectory, { mode: 0o700 });
  const stageInput = { ...input, pullNumber: 16, transport, receiptsDirectory };
  assert.deepEqual(await stageHotfixMetadata(stageInput), { status: 'blocked', reason: 'hotfix_stage_target_stale' });
  assert.equal(advanceCalls, 0);
  assert.equal(await readHotfixStageReceipt(receiptsDirectory, binding.repository, 16), null);
  target = binding.branch;
  targetRepo = 'elsewhere/forgehands';
  assert.deepEqual(await stageHotfixMetadata(stageInput), { status: 'blocked', reason: 'hotfix_stage_target_stale' });
  assert.equal(advanceCalls, 0);
  targetRepo = 'marcel/forgeHands';
  let stagePost = 0;
  // The stage start goes through the forge's dispatchWorkflow, with the forge's own credential (the operator decision of 2026-12-14).
  const forge = {
    dispatchWorkflow: async (repository: string, workflow: string, ref: string, inputs: Json) => {
      stagePost++;
      assert.equal(repository, binding.repository);
      assert.equal(workflow, 'hotfix-stage-anchor.yaml');
      assert.equal(ref, 'master');
      assert.equal(remoteGit('rev-parse', issueRef), reviewedSha);
      const receipt = await readHotfixStageReceipt(receiptsDirectory, binding.repository, 16);
      assert.ok(receipt);
      assert.deepEqual(inputs, encodeHotfixStageDispatch(receipt));
      return { id: 43, run_number: 39, jobs: ['attest'] };
    },
  };
  const withStageDispatch = { ...stageInput, dispatch: { enabled: true, dryRun: false, forge } };
  assert.deepEqual(await stageHotfixMetadata(withStageDispatch), {
    status: 'staged',
    commit: reviewedSha,
    alreadyPresent: false,
    dispatch: { status: 'dispatched', runId: '43' },
  });
  assert.deepEqual(await stageHotfixMetadata(withStageDispatch), {
    status: 'staged',
    commit: reviewedSha,
    alreadyPresent: true,
    dispatch: { status: 'already_dispatched', runId: '43' },
  });
  assert.equal(stagePost, 1);
  assert.deepEqual(await readHotfixStageReceipt(receiptsDirectory, binding.repository, 16), {
    version: 1,
    kind: 'forgehands-hotfix-stage',
    binding,
    pullNumber: 16,
    publishedBaseSha: baseSha,
    fixSha,
    reviewedSha,
  });
  assert.equal(advanceCalls, 1);
  assert.equal(remoteGit('rev-parse', baseRef), baseSha);
  assert.equal(remoteGit('rev-parse', defaultRef), defaultSha);
  assert.equal(remoteGit('tag', '--list'), '');
  git('push', '-q', remote, 'refs/tags/v1.2.3:refs/tags/v1.2.3');
  const anchorDir = join(directory, '.git', 'stage-anchor');
  git('clone', '-q', '--no-tags', '--branch', 'master', remote, anchorDir);
  const localReceipt = await readHotfixStageReceipt(receiptsDirectory, binding.repository, 16);
  assert.ok(localReceipt);
  const receipt = encodeHotfixStageDispatch(localReceipt);
  assert.ok(receipt);
  let stageReads = 0;
  let hidePublishedBase = false;
  const anchorInput: Parameters<typeof anchorHotfixStage>[0] = {
    cwd: anchorDir,
    env: {
      STAGE_ENABLED: '1',
      STAGE_SERVICE: 'stage-bot',
      STAGE_ACTOR: 'stage-bot',
      STAGE_REF: 'refs/heads/master',
      STAGE_EVENT: 'workflow_dispatch',
      STAGE_RECEIPT: receipt.receipt,
      STAGE_RECEIPT_DIGEST: receipt.receipt_digest,
      FORGEJO_TOKEN: 'fixture-only',
      FORGEJO_SERVER_URL: binding.origin,
      FORGEJO_REPOSITORY: binding.repository,
      WORKFLOW_SHA: defaultSha,
    },
    testLocalRemote: remote,
    send: async (target, options) => {
      stageReads++;
      const url = new URL(String(target));
      assert.equal(options?.redirect, 'error');
      if (url.pathname.endsWith('/pulls/16')) {
        // The anchor reads the pull through the forge at the fixture origin, the same as its release read.
        assert.equal(url.origin, 'http://127.0.0.1:6789');
        return Response.json(await transport.readPull(16));
      }
      assert.equal(url.pathname, '/api/v1/repos/' + binding.repository + '/releases/tags/v1.2.3');
      return Response.json({
        id: 8,
        tag_name: 'v1.2.3',
        draft: false,
        prerelease: hidePublishedBase,
        target_commitish: baseSha,
        published_at: '2026-12-13T04:18:00Z',
      });
    },
  };
  await assert.rejects(
    anchorHotfixStage({ ...anchorInput, env: { ...anchorInput.env, STAGE_ACTOR: 'ordinary-user' } }),
    /unverified/,
  );
  await assert.rejects(
    anchorHotfixStage({ ...anchorInput, env: { ...anchorInput.env, STAGE_RECEIPT_DIGEST: 'a'.repeat(64) } }),
    /unverified/,
  );
  // The receipt names its repository and forge; a run in any other repository or forge is refused before the first read.
  await assert.rejects(
    anchorHotfixStage({ ...anchorInput, env: { ...anchorInput.env, FORGEJO_REPOSITORY: 'other-owner/elsewhere' } }),
    /unverified/,
  );
  await assert.rejects(
    anchorHotfixStage({ ...anchorInput, env: { ...anchorInput.env, FORGEJO_SERVER_URL: 'https://other.example' } }),
    /unverified/,
  );
  assert.equal(stageReads, 0);
  await anchorHotfixStage(anchorInput);
  assert.equal(stageReads, 3);
  assert.equal(remoteGit('rev-parse', issueRef), reviewedSha);
  assert.equal(remoteGit('rev-parse', baseRef), baseSha);
  assert.equal(remoteGit('tag', '--list'), 'v1.2.3');
  hidePublishedBase = true;
  await assert.rejects(anchorHotfixStage(anchorInput), /unverified/);
  hidePublishedBase = false;
  target = 'master';
  await assert.rejects(anchorHotfixStage(anchorInput), /unverified/);
  target = binding.branch;

  git('checkout', '-qf', '--detach', reviewedSha);
  const reviewed = planHotfixFromGit({ ...input, reviewedSha });
  assert.deepEqual(reviewed, plan);
  write('package.json', 'other reviewed content\n');
  git('add', 'package.json');
  git('commit', '-qam', 'extra unrelated metadata');
  const wrongHead = git('rev-parse', 'HEAD');
  competingSha = wrongHead;
  remoteGit('update-ref', issueRef, fixSha, reviewedSha); // Test reset only in the temporary remote.
  assert.deepEqual(await stageHotfixMetadata(stageInput), { status: 'blocked', reason: 'hotfix_stage_unconfirmed' });
  assert.equal(remoteGit('rev-parse', issueRef), competingSha);
  assert.equal(advanceCalls, 2);
  assert.deepEqual(planHotfixFromGit({ ...input, reviewedSha: wrongHead }), {
    status: 'blocked',
    reason: 'hotfix_patch_metadata_unverified',
  });

  git('checkout', '-qb', 'maintenance-integration', baseSha);
  git('merge', '--no-ff', '-qm', 'merge reviewed hotfix', reviewedSha);
  const mergedSha = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/release/1.2', mergedSha);
  assert.deepEqual(planHotfixFromGit(input), { status: 'blocked', reason: 'hotfix_unverified_patch_history' });
  assert.deepEqual(createHotfixMetadataCommit(input), {
    status: 'blocked',
    reason: 'hotfix_unverified_patch_history',
  });
  assert.deepEqual(planHotfixFromGit({ ...input, reviewedSha }), plan);
  const required = [
    { name: 'lint', source: 'forgejo' },
    { name: 'image E2E', source: 'github-image' },
  ] as const;
  let observedTip = mergedSha;
  let observedCheckSha = mergedSha;
  let moveOnRead = false;
  const publishInput: Parameters<typeof verifyHotfixPublicationCandidate>[0] = {
    ...input,
    workflowSha: baseSha,
    pullNumber: 16,
    reviewedSha,
    mergeSha: mergedSha,
    forge: {
      branchTip: async () => observedTip,
      getPull: async () => ({
        number: 16,
        state: 'closed',
        merged: true,
        merge_commit_sha: mergedSha,
        title: 'Hotfix',
        updated_at: '2026-12-13T03:18:00Z',
        head: { ref: 'ai/issue-16', sha: reviewedSha, repo: { full_name: binding.repository } },
        base: { ref: binding.branch, repo: { full_name: binding.repository } },
      }),
    },
    ci: {
      required: [...required],
      readChecks: async (target, commit) => {
        assert.deepEqual([target, commit], [binding.repository, mergedSha]);
        if (moveOnRead) observedTip = defaultSha;
        return required.map((check) => ({ ...check, commitSha: observedCheckSha, conclusion: 'success' as const }));
      },
    },
  };
  assert.deepEqual(await verifyHotfixPublicationCandidate(publishInput), {
    status: 'verified',
    repository: binding.repository,
    branch: binding.branch,
    issue: 16,
    pullNumber: 16,
    tag: 'v1.2.4',
    fixSha,
    reviewedSha,
    mergeSha: mergedSha,
  });
  assert.equal((await verifyHotfixPublicationCandidate({ ...publishInput, reviewedSha: wrongHead })).status, 'blocked');
  observedCheckSha = reviewedSha;
  assert.deepEqual(await verifyHotfixPublicationCandidate(publishInput), {
    status: 'blocked',
    reason: 'hotfix_publication_ci_unverified',
  });
  observedCheckSha = mergedSha;
  moveOnRead = true;
  assert.deepEqual(await verifyHotfixPublicationCandidate(publishInput), {
    status: 'blocked',
    reason: 'hotfix_publication_forge_merge_unverified',
  });
  moveOnRead = false;
  observedTip = mergedSha;
  const tagRef = 'refs/tags/v1.2.4';
  let approvalReads = 0;
  let writes = 0;
  let approvedMerge = reviewedSha;
  let approvalWorkflowSha = baseSha;
  const approvalSend: typeof fetch = async (target, options) => {
    approvalReads++;
    const url = new URL(String(target));
    assert.equal(url.origin, 'https://git.szb.marcel.codes');
    assert.equal(options?.method, 'GET');
    const stagePath = '/api/v1/repos/' + binding.repository + '/actions/runs/43';
    if (url.pathname === stagePath + '/jobs') {
      return Response.json([
        {
          id: 8,
          repo_id: 8,
          run_id: 43,
          handle: 'attest',
          name: 'Verify the staged hotfix',
          attempt: 1,
          status: 'success',
        },
      ]);
    }
    if (url.pathname === stagePath) {
      return Response.json({
        id: 43,
        workflow_id: 'hotfix-stage-anchor.yaml',
        event: 'workflow_dispatch',
        trigger_event: 'workflow_dispatch',
        prettyref: 'master',
        commit_sha: defaultSha,
        is_ref_deleted: false,
        is_fork_pull_request: false,
        status: 'success',
        title: 'ForgeHands hotfix stage ' + receipt.receipt_digest,
        event_payload: JSON.stringify({
          inputs: receipt,
          sender: { id: 10, login: 'stage-bot' },
          repository: { id: 8 },
        }),
        repository: { id: 8, full_name: binding.repository },
        trigger_user: { id: 10, login: 'stage-bot' },
        created: '2026-12-13T04:15:00Z',
        stopped: '2026-12-13T04:16:00Z',
        updated: '2026-12-13T04:16:01Z',
      });
    }
    const path = '/api/v1/repos/' + binding.repository + '/actions/runs/44';
    if (url.pathname === path + '/jobs') {
      return Response.json([
        {
          id: 7,
          repo_id: 8,
          run_id: 44,
          handle: 'publish',
          name: 'Publish approved hotfix',
          attempt: 1,
          status: 'running',
        },
      ]);
    }
    assert.equal(url.pathname, path);
    return Response.json({
      id: 44,
      workflow_id: 'hotfix-publish.yaml',
      event: 'workflow_dispatch',
      trigger_event: 'workflow_dispatch',
      prettyref: 'master',
      commit_sha: approvalWorkflowSha,
      is_ref_deleted: false,
      is_fork_pull_request: false,
      status: 'running',
      title: 'Publish hotfix #16 ' + reviewedSha + ' ' + approvedMerge + ' v1.2.4',
      event_payload: JSON.stringify({
        inputs: {
          pull_request: '16',
          reviewed_sha: reviewedSha,
          merge_sha: approvedMerge,
          confirm_tag: 'v1.2.4',
          confirm_publish: 'true',
          stage_run_id: '43',
        },
      }),
      repository: { id: 8, full_name: binding.repository },
      trigger_user: { id: 9, login: 'release-operator' },
      created: '2026-12-13T04:18:00Z',
      updated: '2026-12-13T04:18:01Z',
    });
  };
  const runtime: Parameters<typeof confirmHotfixDispatch>[1] = {
    enabled: true,
    dryRun: false,
    operator: 'release-operator',
    evidence: {
      kind: 'forgejo',
      runId: '43',
      stageService: 'stage-bot',
      trustedWorkflowCommit: (sha) => sha === defaultSha,
    },
    runId: '44',
    forge: hotfixForgeOn(approvalSend, 'fixture-only'),
    tag: 'v1.2.4',
    now: () => Date.parse('2026-12-13T04:20:00Z'),
    tags: {
      observe: async (repository, tag) => {
        assert.deepEqual([repository, tag], [binding.repository, 'v1.2.4']);
        if (!remoteGit('tag', '--list', tag)) return { kind: 'absent' };
        return { kind: 'present', commitSha: remoteGit('rev-parse', tagRef + '^{commit}') };
      },
      create: async (repository, tag, sha) => {
        writes++;
        assert.deepEqual([repository, tag, sha], [binding.repository, 'v1.2.4', mergedSha]);
        git('push', '-q', '--force-with-lease=' + tagRef + ':', remote, sha + ':' + tagRef);
        throw new Error('test: transport disconnected after tag push');
      },
    },
  };
  assert.equal(
    (await confirmHotfixDispatch({ ...publishInput, repository: binding.repository }, { ...runtime, enabled: false }))
      .status,
    'blocked',
  );
  assert.equal(
    (await confirmHotfixDispatch({ ...publishInput, repository: binding.repository }, { ...runtime, dryRun: true }))
      .status,
    'blocked',
  );
  assert.deepEqual(
    await confirmHotfixDispatch({ ...publishInput, repository: binding.repository, pullNumber: 17 }, runtime),
    {
      status: 'blocked',
      reason: 'hotfix_stage_receipt_unverified',
    },
  );
  assert.deepEqual(
    await confirmHotfixDispatch({ ...publishInput, repository: binding.repository, reviewedSha: wrongHead }, runtime),
    {
      status: 'blocked',
      reason: 'hotfix_stage_receipt_unverified',
    },
  );
  assert.equal(approvalReads, 2); // Only Stage lookups for the missing/wrong PR identity; no Publish approval reads.
  assert.deepEqual(await confirmHotfixDispatch({ ...publishInput, repository: binding.repository }, runtime), {
    status: 'blocked',
    reason: 'hotfix_publication_approval_unverified',
  });
  approvedMerge = mergedSha;
  observedCheckSha = defaultSha;
  assert.deepEqual(await confirmHotfixDispatch({ ...publishInput, repository: binding.repository }, runtime), {
    status: 'blocked',
    reason: 'hotfix_publication_ci_unverified',
  });
  observedCheckSha = mergedSha;
  assert.equal(writes, 0);
  assert.equal(remoteGit('tag', '--list', 'v1.2.4'), '');
  assert.equal(
    (await confirmHotfixDispatch({ ...publishInput, repository: binding.repository }, runtime)).status,
    'already_tagged',
  );
  assert.equal(
    (await confirmHotfixDispatch({ ...publishInput, repository: binding.repository }, runtime)).status,
    'already_tagged',
  );
  assert.equal(remoteGit('rev-parse', tagRef), mergedSha);
  remoteGit('update-ref', tagRef, defaultSha, mergedSha); // Test conflict only in an isolated bare repository.
  assert.deepEqual(await confirmHotfixDispatch({ ...publishInput, repository: binding.repository }, runtime), {
    status: 'blocked',
    reason: 'tag_conflict',
  });
  assert.equal(remoteGit('rev-parse', tagRef), defaultSha);
  assert.equal(writes, 1);
  // The actual workflow entry point, with real create-only Git transport and native Forgejo/GitHub responses.
  remoteGit('update-ref', '-d', tagRef, defaultSha);
  remoteGit('update-ref', baseRef, mergedSha, baseSha);
  approvalWorkflowSha = defaultSha;
  let imageConclusion = 'failure';
  const repoApi = '/api/v1/repos/' + binding.repository + '/';
  const providerRepo = { id: 8, full_name: binding.repository };
  const gitHubRepo = { full_name: 'BelphegorPrime/ForgeHands' };
  const forgeJobs = ['lint', 'test'];
  const githubJobs = ['Test', 'Build image once', 'Isolated Forgejo E2E (amd64)', 'Isolated Forgejo E2E (arm64)'];
  const launch = {
    cwd: anchorDir,
    env: {
      HOTFIX_PUBLISH: '1',
      HOTFIX_CONFIRM: 'true',
      PUBLISH_EVENT: 'workflow_dispatch',
      PUBLISH_REF: 'refs/heads/master',
      PUBLISH_ACTOR: 'release-operator',
      PUBLISH_OPERATOR: 'release-operator',
      STAGE_SERVICE: 'stage-bot',
      PUBLISH_RUN_ID: '44',
      STAGE_RUN_ID: '43',
      HOTFIX_PR: '16',
      HOTFIX_REVIEWED_SHA: reviewedSha,
      HOTFIX_MERGE_SHA: mergedSha,
      HOTFIX_TAG: 'v1.2.4',
      WORKFLOW_SHA: defaultSha,
      FORGEJO_TOKEN: 'fixture-only',
      TAG_TOKEN: 'fixture-tag-only',
      FORGEJO_SERVER_URL: 'https://git.szb.marcel.codes',
      FORGEJO_REPOSITORY: binding.repository,
    },
    testLocalRemote: remote,
    now: runtime.now,
    send: (async (raw, options) => {
      const url = new URL(String(raw));
      if (url.pathname === repoApi + 'pulls/16')
        return Response.json(await publishInput.forge.getPull(binding.repository, 16));
      if (url.pathname === repoApi + 'commits/' + mergedSha + '/status')
        return Response.json(
          {
            sha: mergedSha,
            repository: providerRepo,
            state: 'success',
            total_count: 2,
            statuses: forgeJobs.map((job, i) => ({
              context: 'ci / ' + job + ' (push)',
              status: 'success',
              target_url: '/' + binding.repository + '/actions/runs/50/jobs/' + i,
            })),
          },
          { headers: { 'x-total-count': '2' } },
        );
      if (url.pathname === repoApi + 'actions/runs')
        return Response.json({
          total_count: 1,
          workflow_runs: [
            {
              id: 51,
              index_in_repo: 50,
              repository: providerRepo,
              workflow_id: 'ci.yaml',
              event: 'push',
              trigger_event: 'push',
              prettyref: binding.branch,
              commit_sha: mergedSha,
              status: 'success',
              is_ref_deleted: false,
              is_fork_pull_request: false,
              updated: '2026-12-13T04:17:00Z',
              event_payload: JSON.stringify({ ref: baseRef, after: mergedSha, head_commit: { id: mergedSha } }),
            },
          ],
        });
      if (url.pathname === repoApi + 'actions/runs/51/jobs')
        return Response.json(
          forgeJobs.map((job, i) => ({
            id: 52 + i,
            repo_id: 8,
            run_id: 51,
            name: job,
            attempt: 1,
            status: 'success',
            html_url:
              'https://git.szb.marcel.codes/' + binding.repository + '/actions/runs/50/jobs/' + i + '/attempt/1',
          })),
        );
      if (url.origin === 'https://api.github.com') {
        if (url.pathname.endsWith('/workflows/418130688/runs'))
          return Response.json({
            total_count: 1,
            workflow_runs: [
              {
                id: 55,
                run_attempt: 1,
                workflow_id: 418130688,
                head_sha: mergedSha,
                head_branch: binding.branch,
                event: 'push',
                status: 'completed',
                conclusion: 'success',
                repository: gitHubRepo,
                head_repository: gitHubRepo,
              },
            ],
          });
        assert.ok(url.pathname.endsWith('/runs/55/attempts/1/jobs'));
        return Response.json({
          total_count: 4,
          jobs: githubJobs.map((name, i) => ({
            name,
            status: 'completed',
            conclusion: i === 3 ? imageConclusion : 'success',
            head_sha: mergedSha,
            run_id: 55,
            run_attempt: 1,
          })),
        });
      }
      return approvalSend(raw, options);
    }) as typeof fetch,
  };
  assert.deepEqual(await publishHotfix({ ...launch, env: { ...launch.env, HOTFIX_CONFIRM: 'false' } }), {
    status: 'blocked',
    reason: 'hotfix_publish_workflow_not_enrolled',
  });
  assert.equal((await publishHotfix(launch)).status, 'blocked');
  assert.equal(remoteGit('tag', '--list', 'v1.2.4'), '');
  imageConclusion = 'success';
  const hashes = new Map<string, string>();
  const save = (path: string, value: unknown) => {
    const body = JSON.stringify(value);
    const digest = 'sha256:' + createHash('sha256').update(body).digest('hex');
    hashes.set(path + digest, body);
    return digest;
  };
  let staleArm = true;
  let release: object | undefined;
  let recordWrites = 0;
  let recordReads = 0;
  const recordImage = (env = launch.env) =>
    recordHotfixImage('v1.2.4', mergedSha, {
      env,
      testLocalRemote: remote,
      send: async (raw, options) => {
        const url = new URL(String(raw));
        const auth = new Headers(options?.headers).get('authorization');
        if (url.origin === 'https://ghcr.io') {
          if (url.pathname === '/token') {
            assert.equal(auth, null);
            return Response.json({ token: 'registry-fixture' });
          }
          assert.equal(auth, 'Bearer registry-fixture');
          const path = url.pathname.replace('/v2/belphegorprime/forgehands', '');
          if (path === '/manifests/v1.2.4') {
            const manifests = ['amd64', 'arm64'].map((architecture) => {
              const config = save('/blobs/', {
                architecture,
                os: 'linux',
                config: {
                  Labels: {
                    'org.opencontainers.image.revision': architecture === 'arm64' && staleArm ? baseSha : mergedSha,
                    'org.opencontainers.image.version': '1.2.4',
                  },
                },
              });
              return {
                platform: { architecture, os: 'linux' },
                digest: save('/manifests/', { config: { digest: config } }),
              };
            });
            const digest = save('/manifests/', { manifests });
            return new Response(hashes.get('/manifests/' + digest), { headers: { 'docker-content-digest': digest } });
          }
          assert.ok(hashes.has(path));
          return new Response(hashes.get(path));
        }
        assert.equal(url.origin, 'https://git.szb.marcel.codes');
        assert.equal(auth, 'token fixture-tag-only');
        if (url.pathname === repoApi + 'releases/tags/v1.2.4' && options?.method === 'GET') {
          recordReads++;
          return release ? Response.json(release) : new Response(null, { status: 404 });
        }
        assert.equal(url.pathname, repoApi + 'releases');
        assert.equal(options?.method, 'POST');
        recordWrites++;
        const body = JSON.parse(String(options.body));
        assert.equal(body.tag_name, 'v1.2.4');
        assert.equal(body.target_commitish, mergedSha);
        assert.equal(body.draft, false);
        assert.equal(body.prerelease, false);
        release = { ...body, id: 61 };
        return new Response(null, { status: 201 });
      },
    });
  assert.equal((await recordImage({ ...launch.env, PUBLISH_EVENT: 'push' })).status, 'blocked');
  assert.equal((await recordImage({ ...launch.env, HOTFIX_MERGE_SHA: baseSha })).status, 'blocked');
  staleArm = false;
  assert.deepEqual(await recordImage(), { status: 'blocked', reason: 'hotfix_tag_not_verified' });
  assert.equal(recordReads, 0);
  assert.equal(recordWrites, 0);
  assert.deepEqual(await publishHotfix(launch), { status: 'tagged', tag: 'v1.2.4', mergeSha: mergedSha });
  assert.deepEqual(await publishHotfix(launch), { status: 'already_tagged', tag: 'v1.2.4', mergeSha: mergedSha });
  staleArm = true;
  assert.equal((await recordImage()).status, 'blocked');
  assert.equal(recordReads, 0);
  assert.equal(recordWrites, 0);
  staleArm = false;
  const recorded = await recordImage();
  assert.equal(recorded.status, 'recorded');
  if (recorded.status !== 'recorded') assert.fail();
  assert.equal(recorded.commitSha, mergedSha);
  assert.match(recorded.digest, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(await recordImage(), { ...recorded, status: 'already_recorded' });
  assert.equal(recordWrites, 1);
  assert.equal(remoteGit('rev-parse', tagRef), mergedSha);
  assert.equal(remoteGit('rev-parse', baseRef), mergedSha);
  assert.equal(remoteGit('rev-parse', defaultRef), defaultSha);

  const forward = prepareVerifiedHotfixForwardPort({
    directory,
    pullNumber: 16,
    releaseBranch: binding.branch,
    defaultBranch: 'master',
    releaseBaseSha: baseSha,
    approvedHeadSha: reviewedSha,
    mergedSha,
    defaultSha,
    fixSha,
    expectedMetadata: plan.files,
  });
  assert.equal(forward.status, 'planned');
  if (forward.status !== 'planned') assert.fail();
  assert.match(forward.patch, /diff --git a\/bug.txt b\/bug.txt/);
  assert.match(forward.patch, /diff --git a\/regression.txt b\/regression.txt/);
  assert.doesNotMatch(forward.patch, /package(?:-lock)?\.json|openapi\.yaml|CHANGELOG\.md|feature\.txt/);
  assert.equal(git('rev-parse', 'refs/remotes/origin/master'), defaultSha);
  assert.equal(git('tag', '--list'), 'v1.2.3');
});
