import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { runnerForge } from '../../src/release/runner-forge.ts';
import { createForgejoHotfixPublicationReader } from '../../src/release/hotfix/publication-forgejo.ts';
import { verifyHotfixStageAnchor } from '../../src/release/hotfix/stage-anchor.ts';
import { createHotfixStageGit } from '../../src/release/hotfix/stage-git.ts';
import { decodeHotfixStageDispatch } from '../../src/release/hotfix/stage-receipt.ts';
import type { PullRequest } from '../../src/types/forge.ts';

const denied = () => new Error('hotfix_stage_attestation_unverified');

export async function anchorHotfixStage({
  cwd = process.cwd(),
  env = process.env,
  send = fetch,
  // Local safe fixture; callers must never populate this from workflow inputs or environment.
  testLocalRemote,
}: {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  send?: typeof fetch;
  testLocalRemote?: string;
} = {}) {
  const {
    STAGE_ENABLED,
    STAGE_SERVICE,
    STAGE_ACTOR,
    STAGE_REF,
    STAGE_EVENT,
    STAGE_RECEIPT,
    STAGE_RECEIPT_DIGEST,
    FORGEJO_TOKEN,
    FORGEJO_SERVER_URL,
    FORGEJO_REPOSITORY,
    WORKFLOW_SHA,
  } = env;
  if (
    STAGE_ENABLED !== '1' ||
    !/^[a-z0-9][a-z0-9_.-]{0,79}$/.test(STAGE_SERVICE ?? '') ||
    STAGE_ACTOR !== STAGE_SERVICE ||
    STAGE_REF !== 'refs/heads/master' ||
    STAGE_EVENT !== 'workflow_dispatch' ||
    !FORGEJO_TOKEN ||
    !/^[\x21-\x7e]{1,512}$/.test(FORGEJO_TOKEN) ||
    !WORKFLOW_SHA ||
    !/^[a-f0-9]{40}$/.test(WORKFLOW_SHA)
  )
    throw denied();

  const receipt = decodeHotfixStageDispatch(STAGE_RECEIPT ?? '', STAGE_RECEIPT_DIGEST ?? '');
  if (!receipt) throw denied();
  const { binding } = receipt;
  // The receipt names the forge and repository ForgeHands issued it for; a run anywhere else is refused.
  const project = binding.repository;
  if (FORGEJO_REPOSITORY?.toLowerCase() !== project || FORGEJO_SERVER_URL !== binding.origin) throw denied();
  const remote = testLocalRemote ?? binding.origin + '/' + project + '.git';
  const git = (...args: string[]) => {
    const call = spawnSync('git', ['-c', 'http.followRedirects=false', '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20_000,
      maxBuffer: 8_192,
      env: {
        PATH: '/usr/bin:/bin',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: testLocalRemote ? 'file' : 'https',
        ...(!testLocalRemote
          ? {
              GIT_CONFIG_COUNT: '1',
              GIT_CONFIG_KEY_0: 'http.' + remote + '.extraHeader',
              GIT_CONFIG_VALUE_0: 'Authorization: token ' + FORGEJO_TOKEN,
            }
          : {}),
      },
    });
    if (call.status !== 0) throw denied();
    return call.stdout.trim();
  };
  if (
    git('rev-parse', '--verify', 'HEAD^{commit}') !== WORKFLOW_SHA ||
    git('rev-parse', '--verify', 'refs/remotes/origin/master^{commit}') !== WORKFLOW_SHA
  )
    throw denied();

  const baseRef = 'refs/heads/' + binding.branch;
  const workRef = 'refs/heads/ai/issue-' + binding.issue;
  const tagRef = 'refs/tags/' + binding.baseTag;
  git(
    'fetch',
    '--quiet',
    '--no-tags',
    '--no-recurse-submodules',
    '--',
    remote,
    baseRef + ':refs/remotes/origin/' + binding.branch,
    workRef + ':refs/remotes/origin/ai/issue-' + binding.issue,
    tagRef + ':' + tagRef,
  );

  const transport = {
    origin: testLocalRemote ? 'http://127.0.0.1:6789' : binding.origin,
    repository: project,
    token: FORGEJO_TOKEN,
    testLocalRemote,
  };
  // The runner's forge token reads the forge (AGENTS.md): the same client as the service, without its dry run.
  const forge = runnerForge(transport.origin, FORGEJO_TOKEN, send);
  const gitTransport = createHotfixStageGit({ ...transport, directory: cwd, binding });
  // A forge without the hotfix reads cannot run the stage, so it is refused before any read.
  if (!forge.releaseByTag || !forge.actionRun || !forge.actionRunJobs) throw new Error('hotfix_forge_unsupported');
  const reads = {
    getPull: forge.getPull.bind(forge),
    releaseByTag: forge.releaseByTag.bind(forge),
    actionRun: forge.actionRun.bind(forge),
    actionRunJobs: forge.actionRunJobs.bind(forge),
  };
  const readPublished = createForgejoHotfixPublicationReader(transport, reads);
  const readPull = async (number: number): Promise<PullRequest | null> => {
    try {
      return await forge.getPull(project, number);
    } catch {
      return null;
    }
  };
  if (!(await verifyHotfixStageAnchor(cwd, receipt, { readPull, readBranch: gitTransport.readBranch, readPublished })))
    throw denied();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  anchorHotfixStage().then(
    () => process.stdout.write('Hotfix stage confirmed. No refs modified.\n'),
    () => {
      process.stderr.write('hotfix_stage_attestation_unverified\n');
      process.exitCode = 1;
    },
  );
}
