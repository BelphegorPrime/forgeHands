import { execFileSync } from 'node:child_process';
import { commitReleaseTag } from '../src/release/commit-tag.ts';
import { assessReleaseMerge, type ReleaseMergePolicy } from '../src/release/merge-evidence.ts';
import { readOperatorRolloutConfirmation } from '../src/release/operator-rollout.ts';
import { parseSemVer } from '../src/release/semver.ts';
import { decodeRecord } from '../src/utils/decoder.ts';
import { pipelineGitTags } from './rc-git-tags.ts';
import { verifyPublishedRcImage } from './rc-image-check.ts';
import { observeDeployedRc } from './rc-rollout-observe.ts';

const record = (value: unknown) => {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : null;
};
const hash = /^[a-f0-9]{40}$/;
const versionPaths = ['package.json', 'package-lock.json', 'openapi.yaml'];
const workflow = 'ghcr.yml';
const mirror = 'BelphegorPrime/ForgeHands';
const requiredForgejo = ['ci / lint (push)', 'ci / test (push)'];
const requiredGithub = ['Test', 'Build image once', 'Isolated Forgejo E2E (amd64)', 'Isolated Forgejo E2E (arm64)'];
const hashCommit = (value: string) => hash.test(value) && /[1-9a-f]/.test(value);
function requireThat(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

function sameRepo(value: unknown, repository: string) {
  const name = record(value)?.full_name;
  return typeof name === 'string' && name.toLowerCase() === repository;
}

function readGit(cwd: string, ...args: string[]) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    cwd,
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

async function fetchObject(
  send: typeof fetch,
  url: URL,
  headers: Record<string, string> = {},
): Promise<Record<string, unknown> | null> {
  let response: Response;
  try {
    response = await send(url, { signal: AbortSignal.timeout(10_000), redirect: 'error', headers });
  } catch {
    throw new Error('evidence_service_unavailable');
  }
  requireThat(response.ok, 'evidence_service_unavailable');
  const bytes = await response.text();
  requireThat(bytes.length <= 1_000_000, 'evidence_response_too_large');
  return record(JSON.parse(bytes));
}

type ObserverPolicy = Parameters<typeof observeDeployedRc>[0];

interface MergeCheckRuntime {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  send?: typeof fetch;
  onVerifiedIdentity?: () => void;
  // Supplied only by a trusted host integration, never by CLI inputs or persisted status.
  rollout?: Pick<ObserverPolicy, 'architecture' | 'scenarios'> & { host: Parameters<typeof observeDeployedRc>[1] };
}

export async function checkReleaseMerge([prText, approvedSha, extra]: string[], runtime: MergeCheckRuntime = {}) {
  const { cwd = process.cwd(), env = process.env, send = fetch, rollout } = runtime;
  const git = (...args: string[]) => readGit(cwd, ...args);
  const number = Number(prText);
  requireThat(
    !extra && /^\d{1,9}$/.test(prText ?? '') && number > 0 && hashCommit(approvedSha ?? ''),
    'invalid_approval_inputs',
  );
  const { FORGEJO_SERVER_URL, FORGEJO_REPOSITORY, FORGEJO_TOKEN } = env;
  requireThat(
    FORGEJO_SERVER_URL && FORGEJO_REPOSITORY?.toLowerCase() === 'marcel/forgehands' && FORGEJO_TOKEN,
    'not_enrolled',
  );
  const origin = new URL(FORGEJO_SERVER_URL);
  requireThat(
    origin.origin === 'https://git.szb.marcel.codes' && origin.pathname === '/' && !origin.search && !origin.hash,
    'invalid_forge_origin',
  );
  const api = new URL('/api/v1/repos/' + FORGEJO_REPOSITORY + '/', origin);
  const forgeHeaders = { Authorization: 'token ' + FORGEJO_TOKEN };
  const pr = await fetchObject(send, new URL('pulls/' + number, api), forgeHeaders);
  const head = record(pr?.head);
  const base = record(pr?.base);
  const mergeSha = pr?.merge_commit_sha;
  const repository = FORGEJO_REPOSITORY.toLowerCase();
  requireThat(
    head &&
      typeof head.sha === 'string' &&
      hashCommit(head.sha) &&
      typeof mergeSha === 'string' &&
      mergeSha === approvedSha &&
      pr?.number === number &&
      pr.merged === true &&
      base?.ref === 'master' &&
      sameRepo(head.repo, repository) &&
      sameRepo(base.repo, repository),
    'merge_not_verified',
  );

  // Only release files may change, and the reviewed PR head must be a parent of the merged commit.
  // Never run code from the candidate commit.
  const masterLine = git('rev-list', '--first-parent', 'refs/remotes/origin/master');
  requireThat(masterLine.split('\n').includes(mergeSha), 'merge_not_on_default_branch');
  const [actual, first, second, unexpected] = git('rev-list', '--parents', '-n1', mergeSha).split(' ');
  requireThat(
    actual === mergeSha && first && !unexpected && (second ? second === head.sha : mergeSha === head.sha),
    'merge_parents_do_not_match_pr',
  );
  const expectedPaths = [...versionPaths, 'CHANGELOG.md'].sort();
  const actualPaths = git('diff', '--name-only', '--no-renames', '-z', first, mergeSha, '--')
    .split('\0')
    .filter(Boolean)
    .sort();
  requireThat(JSON.stringify(actualPaths) === JSON.stringify(expectedPaths), 'not_a_release_only_merge');

  const packageAfter = record(JSON.parse(git('show', mergeSha + ':package.json')));
  const packageBefore = record(JSON.parse(git('show', first + ':package.json')));
  const version = packageAfter?.version;
  const previous = packageBefore?.version;
  const parsed = typeof version === 'string' && parseSemVer(version);
  const stable = parsed && parsed.prerelease.length === 0;
  requireThat(
    typeof version === 'string' &&
      version.length <= 120 &&
      parsed &&
      (stable
        ? head.ref === 'release/stable/' + version
        : parsed.prerelease[0] === 'rc' && head.ref === 'release/rc/' + version),
    'not_a_release_candidate_branch',
  );
  requireThat(typeof previous === 'string' && parseSemVer(previous), 'invalid_previous_version');
  requireThat(
    JSON.stringify({ ...packageBefore, version }) === JSON.stringify(packageAfter),
    'package_changed_beyond_version',
  );
  const lock = record(JSON.parse(git('show', mergeSha + ':package-lock.json')));
  const lockBefore = record(JSON.parse(git('show', first + ':package-lock.json')));
  const rootLock = record(record(lock?.packages)?.['']);
  const beforePackages = record(lockBefore?.packages);
  const oldRoot = record(beforePackages?.['']);
  requireThat(
    oldRoot?.version === previous &&
      lockBefore?.version === previous &&
      JSON.stringify({ ...lockBefore, version, packages: { ...beforePackages, '': { ...oldRoot, version } } }) ===
        JSON.stringify(lock),
    'lock_changed_beyond_version',
  );
  const apiAfter = git('show', mergeSha + ':openapi.yaml');
  const apiBefore = git('show', first + ':openapi.yaml');
  const apiVersion = apiAfter.match(/^ {2}version: ['"]?([^'"\s]+)['"]?$/gm);
  const changelog = git('show', mergeSha + ':CHANGELOG.md');
  requireThat(
    lock?.version === version &&
      rootLock?.version === version &&
      apiVersion?.length === 1 &&
      apiVersion[0].replace(/^ {2}version: ['"]?|['"]$/g, '') === version &&
      apiAfter.replace(apiVersion[0], '  version: ' + previous) === apiBefore &&
      changelog.split('\n').some((line) => line === '## ' + version || line.startsWith('## ' + version + ' - ')),
    'release_versions_differ',
  );
  requireThat(
    record(JSON.parse(git('show', first + ':package.json')))?.version !== version,
    'release_version_unchanged',
  );

  runtime.onVerifiedIdentity?.();
  const tag = 'v' + version;
  const combined = await fetchObject(send, new URL('commits/' + mergeSha + '/status', api), forgeHeaders);
  requireThat(
    combined?.sha === mergeSha &&
      combined.state === 'success' &&
      Array.isArray(combined.statuses) &&
      combined.total_count === combined.statuses.length &&
      requiredForgejo.every((context) => {
        const matches = (combined.statuses as unknown[]).map(record).filter((row) => row?.context === context);
        return matches.length === 1 && (matches[0]?.status ?? matches[0]?.state) === 'success';
      }),
    'forgejo_merge_ci_not_green',
  );

  const gh = new URL('https://api.github.com/repos/' + mirror + '/actions/');
  const runs = await fetchObject(
    send,
    new URL('workflows/' + workflow + '/runs?event=push&branch=master&per_page=20&head_sha=' + mergeSha, gh),
  );
  requireThat(
    runs?.total_count === 1 && Array.isArray(runs.workflow_runs) && runs.workflow_runs.length === 1,
    'ambiguous_image_ci',
  );
  const run = record(runs.workflow_runs[0]);
  requireThat(
    run?.head_sha === mergeSha &&
      run.head_branch === 'master' &&
      run.event === 'push' &&
      run.status === 'completed' &&
      run.conclusion === 'success' &&
      Number.isSafeInteger(run.id) &&
      Number.isSafeInteger(run.run_attempt),
    'image_merge_ci_not_green',
  );
  const jobs = await fetchObject(
    send,
    new URL('runs/' + run.id + '/attempts/' + run.run_attempt + '/jobs?per_page=100', gh),
  );
  requireThat(Array.isArray(jobs?.jobs) && jobs.total_count === jobs.jobs.length, 'incomplete_image_checks');
  const checks = jobs.jobs
    .filter((job) => record(job)?.status === 'completed')
    .map((job) => {
      const row = record(job);
      return { source: 'github-image', name: row?.name, commitSha: row?.head_sha, conclusion: row?.conclusion };
    });
  const policy: ReleaseMergePolicy = {
    repository,
    defaultBranch: 'master',
    tagPattern: 'v{version}',
    prerelease: 'rc',
    requiredChecks: requiredGithub.map((name) => ({ source: 'github-image', name })),
  };
  let rcProof:
    | {
        repository: string;
        tag: string;
        commitSha: string;
        digest: string;
        verified: true;
        sameBaseTree: true;
        postRolloutE2e: Awaited<ReturnType<typeof observeDeployedRc>>;
        operatorRollout: Awaited<ReturnType<typeof readOperatorRolloutConfirmation>>;
      }
    | undefined;
  if (stable) {
    // The last RC distribution must already be verified, and stable may only promote its exact source tree.
    requireThat(previous.startsWith(version + '-rc.'), 'matching_rc_required');
    const previousTag = 'v' + previous;
    const rcSha = git('rev-parse', '--verify', 'refs/tags/' + previousTag + '^{commit}');
    requireThat(hashCommit(rcSha), 'matching_rc_required');
    requireThat(
      git('rev-parse', rcSha + '^{tree}') === git('rev-parse', first + '^{tree}'),
      'stable_source_differs_from_rc',
    );
    const image = await verifyPublishedRcImage(previousTag, rcSha, send);
    const receipt = await fetchObject(send, new URL('releases/tags/' + previousTag, api), forgeHeaders);
    requireThat(
      receipt?.tag_name === previousTag &&
        receipt?.prerelease === true &&
        receipt?.draft === false &&
        typeof receipt.body === 'string' &&
        receipt.body.split('\n').includes('Merge commit: ' + rcSha) &&
        receipt.body.split('\n').includes('Verified image: ' + image.image + '@' + image.digest),
      'verified_rc_receipt_required',
    );
    // A published image alone is not proof of rollout. An enrolled caller may
    // request a fresh observation; there is no CLI or raw receipt input for it.
    const postRolloutE2e = rollout
      ? await observeDeployedRc(
          {
            tag: previousTag,
            commitSha: rcSha,
            digest: image.digest,
            architecture: rollout.architecture,
            scenarios: rollout.scenarios,
          },
          rollout.host,
          { send },
        )
      : null;
    const operatorRollout =
      env.RC_ROLLOUT_RUN_ID && env.RC_WORKFLOW_REF === 'refs/heads/master' && env.RC_PUBLISH_APPROVER
        ? await readOperatorRolloutConfirmation(
            {
              repository,
              api,
              forgeOrigin: origin.origin,
              token: FORGEJO_TOKEN,
              runId: env.RC_ROLLOUT_RUN_ID,
              operator: env.RC_PUBLISH_APPROVER,
              workflowSha: git('rev-parse', 'HEAD'),
              tag: previousTag,
              commitSha: rcSha,
              digest: image.digest,
            },
            send,
          )
        : null;
    rcProof = {
      repository,
      tag: previousTag,
      commitSha: rcSha,
      digest: image.digest,
      verified: true,
      sameBaseTree: true,
      postRolloutE2e,
      operatorRollout,
    };
  }
  const identity = { repository, pullRequest: number, tag, headSha: head.sha };
  return assessReleaseMerge(
    policy,
    identity,
    { ...identity, mergeSha, merged: true, baseBranch: base.ref },
    checks,
    { ...identity, mergeSha: approvedSha, confirmed: true },
    rcProof,
  );
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const publish = args[0] === '--publish-tag';
    const confirmation = publish ? args.splice(0, 2)[1] : undefined;
    const gate = await checkReleaseMerge(args);
    if (!publish || gate.status !== 'verified') {
      process.stdout.write(JSON.stringify(gate) + '\n');
      if (gate.status === 'blocked') process.exitCode = 1;
    } else {
      const { FORGEJO_SERVER_URL, FORGEJO_REPOSITORY, RC_PUBLISH_APPROVER, RC_WORKFLOW_ACTOR } = process.env;
      requireThat(
        confirmation === gate.tag &&
          (gate.tag.includes('-rc.') || process.env.RC_STABLE_CONFIRMATION_ENABLED === '1') &&
          Boolean(RC_PUBLISH_APPROVER) &&
          RC_PUBLISH_APPROVER === RC_WORKFLOW_ACTOR &&
          FORGEJO_REPOSITORY?.toLowerCase() === gate.repository &&
          readGit(process.cwd(), 'remote', 'get-url', 'origin') ===
            FORGEJO_SERVER_URL + '/' + FORGEJO_REPOSITORY + '.git',
        'release_not_confirmed',
      );
      const result = await commitReleaseTag(gate, pipelineGitTags(process.cwd(), gate.repository));
      process.stdout.write(JSON.stringify(result) + '\n');
      if (result.status === 'blocked') process.exitCode = 1;
    }
  } catch (error) {
    // Do not print forge responses, command arguments, or credential-bearing headers.
    const reason = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'unverified_release';
    process.stdout.write(JSON.stringify({ status: 'blocked', reason }) + '\n');
    process.exitCode = 1;
  }
}
