import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import type { PipelineTags } from '../../src/release/commit-tag.ts';
import { confirmHotfixDispatch } from '../../src/release/hotfix/dispatch-tag.ts';
import { createHotfixMergeChecks } from '../../src/release/hotfix/merge-checks.ts';
import { hotfixApprovalTitle } from '../../src/release/hotfix/operator-approval.ts';
import { GitHubForge, githubTransport } from '../../src/forge/github/index.ts';
import { runnerForge } from '../../src/release/runner-forge.ts';
import { nativeHotfixStageRunId, readNativeHotfixStage } from '../../src/release/hotfix/stage-native.ts';
import type { PullRequest } from '../../src/types/forge.ts';
import { verifyPublishedRcImage } from '../rc-image-check.ts';
import { recordVerifiedPrerelease } from '../rc-record-release.ts';

const server = 'https://git.szb.marcel.codes';
const oid = (s: string) => /^[a-f0-9]{40}$/.test(s) && /[1-9a-f]/.test(s);
const validToken = (s: string) => /^[\x21-\x7e]{1,512}$/.test(s);
const stableTag = (s: string) => /^v(?:0|[1-9]\d{0,15})\.(?:0|[1-9]\d{0,15})\.(?:0|[1-9]\d{0,15})$/.test(s);
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;

export async function publishHotfix({
  cwd = process.cwd(),
  env = process.env,
  send = fetch,
  now = () => Date.now(),
  testLocalRemote,
}: {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  send?: typeof fetch;
  now?: () => number;
  testLocalRemote?: string;
} = {}) {
  const {
    HOTFIX_PUBLISH: enabled,
    PUBLISH_EVENT,
    PUBLISH_REF,
    PUBLISH_ACTOR,
    PUBLISH_OPERATOR: operator = '',
    STAGE_SERVICE: stageService = '',
    PUBLISH_RUN_ID: runId = '',
    STAGE_RUN_ID: stageRunId = '',
    HOTFIX_PR: pr = '',
    HOTFIX_REVIEWED_SHA: reviewedSha = '',
    HOTFIX_MERGE_SHA: mergeSha = '',
    HOTFIX_TAG: tag = '',
    HOTFIX_CONFIRM,
    WORKFLOW_SHA: workflowSha = '',
    FORGEJO_TOKEN: token = '',
    TAG_TOKEN: tagToken = '',
    FORGEJO_SERVER_URL,
    FORGEJO_REPOSITORY,
    GITHUB_READ_TOKEN,
  } = env;
  // The repository is the one this runner is in: the workflow runs in the repository it publishes, and the receipt must name the same one.
  const project = (FORGEJO_REPOSITORY ?? '').toLowerCase();
  const primary = server + '/' + project + '.git';
  const pullNumber = Number(pr);
  if (
    enabled !== '1' ||
    HOTFIX_CONFIRM !== 'true' ||
    PUBLISH_EVENT !== 'workflow_dispatch' ||
    PUBLISH_REF !== 'refs/heads/master' ||
    PUBLISH_ACTOR !== operator ||
    stageService === operator ||
    !/^[a-z0-9][a-z0-9_.-]{0,79}$/.test(operator) ||
    !/^[a-z0-9][a-z0-9_.-]{0,79}$/.test(stageService) ||
    !nativeHotfixStageRunId(stageRunId) ||
    !nativeHotfixStageRunId(runId) ||
    !/^[1-9]\d{0,15}$/.test(pr) ||
    !hotfixApprovalTitle({ pullNumber, headSha: reviewedSha, mergeSha, tag }) ||
    !oid(workflowSha) ||
    !validToken(token) ||
    !validToken(tagToken) ||
    token === tagToken ||
    FORGEJO_SERVER_URL !== server ||
    !/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(project)
  )
    return blocked('hotfix_publish_workflow_not_enrolled');

  const remote = testLocalRemote ?? primary;
  const git = (access: 'none' | 'read' | 'tag', ...args: string[]) => {
    const auth = access === 'tag' ? tagToken : token;
    const invoked = spawnSync(
      'git',
      [
        '-c',
        'http.followRedirects=false',
        '-c',
        'credential.helper=',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'push.followTags=false',
        ...args,
      ],
      {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
        env: {
          PATH: '/usr/bin:/bin',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_NO_LAZY_FETCH: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ALLOW_PROTOCOL: access === 'none' ? '' : testLocalRemote ? 'file' : 'https',
          ...(!testLocalRemote && access !== 'none'
            ? {
                GIT_CONFIG_COUNT: '1',
                GIT_CONFIG_KEY_0: 'http.' + primary + '.extraHeader',
                GIT_CONFIG_VALUE_0: 'Authorization: token ' + auth,
              }
            : {}),
        },
      },
    );
    if (invoked.status !== 0) throw new Error('hotfix_publish_git_unverified');
    return invoked.stdout.trimEnd();
  };
  const branchTip = (ref: string) => {
    const row = git('read', 'ls-remote', '--refs', '--', remote, ref);
    const [sha, name, extra] = row.split(/\t|\n/);
    return sha && oid(sha) && name === ref && extra === undefined ? sha : null;
  };
  try {
    if (
      git('none', 'rev-parse', '--verify', 'HEAD^{commit}') !== workflowSha ||
      git('none', 'rev-parse', '--verify', 'refs/remotes/origin/master^{commit}') !== workflowSha ||
      branchTip('refs/heads/master') !== workflowSha
    )
      return blocked('hotfix_publish_workflow_unverified');
    const master = new Set(git('none', 'rev-list', '--first-parent', workflowSha).split('\n'));
    const stagePath = ':.forgejo/workflows/hotfix-stage-anchor.yaml';
    const stageBlob = git('none', 'rev-parse', '--verify', workflowSha + stagePath);
    const trustedWorkflowCommit = (sha: string) =>
      master.has(sha) && git('none', 'rev-parse', '--verify', sha + stagePath) === stageBlob;

    // The runner's forge token reads the forge (AGENTS.md); the publication tag token is not used for reads.
    const forge = runnerForge(server, token, send);
    // A forge without these reads cannot run a hotfix, so it is refused before any read.
    if (
      !forge.releaseByTag ||
      !forge.actionRun ||
      !forge.actionRunJobs ||
      !forge.commitStatusPage ||
      !forge.actionRunsOf ||
      !forge.actionRunJobList
    )
      throw new Error('hotfix_forge_unsupported');
    const reads = {
      getPull: forge.getPull.bind(forge),
      releaseByTag: forge.releaseByTag.bind(forge),
      actionRun: forge.actionRun.bind(forge),
      actionRunJobs: forge.actionRunJobs.bind(forge),
    };
    const stage = await readNativeHotfixStage(
      { repository: project, runId: stageRunId, pullNumber, reviewedSha, stageService, trustedWorkflowCommit },
      reads,
      now,
    );
    if (!stage || tag !== 'v' + stage.receipt.binding.nextVersion) return blocked('hotfix_stage_receipt_unverified');
    const { branch, baseTag } = stage.receipt.binding;
    const releaseRef = 'refs/heads/' + branch;
    const releaseTag = 'refs/tags/' + baseTag;
    git(
      'read',
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-recurse-submodules',
      '--',
      remote,
      releaseRef + ':refs/remotes/origin/' + branch,
      releaseTag + ':' + releaseTag,
    );
    // Squash merges may not keep the reviewed object in the maintenance history. Never use a different SHA.
    try {
      git('none', 'cat-file', '-e', reviewedSha + '^{commit}');
    } catch {
      git('read', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--', remote, reviewedSha);
    }

    const readPull = async (repo: string, n: number): Promise<PullRequest> => {
      if (repo !== project || n !== pullNumber) throw new Error('hotfix_pull_unavailable');
      return reads.getPull(repo, n);
    };
    const exactTagRef = 'refs/tags/' + tag;
    function scope(repo: string, name: string) {
      if (repo !== project || name !== tag || !stableTag(name)) throw new Error('hotfix_tag_out_of_scope');
    }
    const tags: PipelineTags = {
      async observe(repo, name) {
        scope(repo, name);
        const peeled = exactTagRef + '^{}';
        const raw = git('read', 'ls-remote', '--tags', '--', remote, exactTagRef, peeled);
        if (!raw) return { kind: 'absent' };
        const results = new Map<string, string>();
        for (const row of raw.split('\n')) {
          const [sha, ref, extra] = row.split('\t');
          if (!oid(sha) || (ref !== exactTagRef && ref !== peeled) || extra !== undefined || results.has(ref))
            return { kind: 'unknown' };
          results.set(ref, sha);
        }
        const target = results.has(exactTagRef) && (results.get(peeled) ?? results.get(exactTagRef));
        return target ? { kind: 'present', commitSha: target } : { kind: 'unknown' };
      },
      async create(repo, name, sha) {
        scope(repo, name);
        if (sha !== mergeSha || branchTip(releaseRef) !== sha || branchTip('refs/heads/master') !== workflowSha)
          throw new Error('hotfix_tag_commit_moved');
        // Explicit empty-ref lease is create-only even under competing writes.
        git(
          'tag',
          'push',
          '--porcelain',
          '--force-with-lease=' + exactTagRef + ':',
          '--',
          remote,
          sha + ':' + exactTagRef,
        );
      },
    };
    const ci = createHotfixMergeChecks(
      {
        origin: server,
        repository: project,
        forgejoWorkflowId: 'ci.yaml',
        forgejoWorkflowName: 'ci',
        forgejoJobs: ['lint', 'test'],
        mirror: 'belphegorprime/forgehands',
        githubWorkflowId: 418130688,
        githubJobs: ['Test', 'Build image once', 'Isolated Forgejo E2E (amd64)', 'Isolated Forgejo E2E (arm64)'],
        releaseBranch: branch,
      },
      // The source reads go through the runner's forge; the mirror reads through the GitHub prototype with its read-only token.
      forge,
      new GitHubForge(githubTransport({ token: GITHUB_READ_TOKEN || undefined, timeoutMs: 10_000 }, send)),
    );
    const result = await confirmHotfixDispatch(
      {
        directory: cwd,
        repository: project,
        workflowSha,
        pullNumber,
        reviewedSha,
        mergeSha,
        forge: {
          getPull: readPull,
          branchTip: async (repo, name) => (repo === project && name === branch ? branchTip(releaseRef) : null),
        },
        ci,
      },
      {
        enabled: true,
        dryRun: false,
        operator,
        tag,
        runId,
        forge: reads,
        tags,
        now,
        evidence: { kind: 'forgejo', runId: stageRunId, stageService, trustedWorkflowCommit },
      },
    );
    if (result.status === 'blocked') return result;
    return { status: result.status, tag, mergeSha } as const;
  } catch {
    return blocked('hotfix_publish_evidence_unavailable');
  }
}

/** Pipeline-only completion step; tag and image are checked again before recording release metadata. */
export async function recordHotfixImage(
  tag: string,
  sha: string,
  {
    env = process.env,
    send = fetch,
    testLocalRemote,
  }: { env?: NodeJS.ProcessEnv; send?: typeof fetch; testLocalRemote?: string } = {},
) {
  const {
    HOTFIX_PUBLISH,
    HOTFIX_CONFIRM,
    PUBLISH_ACTOR,
    PUBLISH_OPERATOR,
    TAG_TOKEN,
    FORGEJO_TOKEN,
    PUBLISH_REF,
    PUBLISH_EVENT,
    HOTFIX_TAG,
    HOTFIX_MERGE_SHA,
    FORGEJO_SERVER_URL,
    FORGEJO_REPOSITORY,
  } = env;
  const project = (FORGEJO_REPOSITORY ?? '').toLowerCase();
  const primary = server + '/' + project + '.git';
  if (
    HOTFIX_PUBLISH !== '1' ||
    HOTFIX_CONFIRM !== 'true' ||
    PUBLISH_REF !== 'refs/heads/master' ||
    PUBLISH_EVENT !== 'workflow_dispatch' ||
    tag !== HOTFIX_TAG ||
    sha !== HOTFIX_MERGE_SHA ||
    !PUBLISH_OPERATOR ||
    PUBLISH_ACTOR !== PUBLISH_OPERATOR ||
    !TAG_TOKEN ||
    !validToken(TAG_TOKEN) ||
    !FORGEJO_TOKEN ||
    !validToken(FORGEJO_TOKEN) ||
    FORGEJO_TOKEN === TAG_TOKEN ||
    !stableTag(tag) ||
    !oid(sha) ||
    FORGEJO_SERVER_URL !== server ||
    !/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(project)
  )
    return blocked('hotfix_publish_workflow_not_enrolled');
  try {
    const artifact = await verifyPublishedRcImage(tag, sha, send);
    const ref = 'refs/tags/' + tag;
    const observed = spawnSync(
      'git',
      [
        '-c',
        'http.followRedirects=false',
        '-c',
        'credential.helper=',
        'ls-remote',
        '--refs',
        '--',
        testLocalRemote ?? primary,
        ref,
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 10_000,
        maxBuffer: 8_192,
        env: {
          PATH: '/usr/bin:/bin',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ALLOW_PROTOCOL: testLocalRemote ? 'file' : 'https',
          ...(!testLocalRemote
            ? {
                GIT_CONFIG_COUNT: '1',
                GIT_CONFIG_KEY_0: 'http.' + primary + '.extraHeader',
                GIT_CONFIG_VALUE_0: 'Authorization: token ' + FORGEJO_TOKEN,
              }
            : {}),
        },
      },
    );
    if (observed.status !== 0 || observed.stdout.trimEnd() !== sha + '\t' + ref)
      return blocked('hotfix_tag_not_verified');
    return await recordVerifiedPrerelease({
      forge: runnerForge(server, TAG_TOKEN, send),
      repository: project,
      tag,
      commitSha: sha,
      image: artifact.image,
      digest: artifact.digest,
    });
  } catch (error) {
    return blocked(
      error instanceof Error && error.message === 'image_registry_unavailable'
        ? 'image_registry_unavailable'
        : 'hotfix_release_record_unverified',
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result =
    process.argv[2] === '--record' && process.argv.length === 5
      ? await recordHotfixImage(process.argv[3], process.argv[4])
      : process.argv.length === 2
        ? await publishHotfix()
        : blocked('hotfix_invalid_invocation');
  process.stdout.write(JSON.stringify(result) + '\n');
  if (result.status === 'blocked') process.exitCode = 1;
}
