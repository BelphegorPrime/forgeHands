import { spawnSync } from 'node:child_process';
import type { Forge } from '../../types/forge.ts';
import { agentBranch } from '../../utils/bot-rules.ts';
import { proveHotfixLineCi } from './line-ci.ts';
import type { createHotfixMergeChecks } from './merge-checks.ts';
import { planHotfixFromGit } from './patch-from-git.ts';
import { readHotfixWorker } from './worker.ts';

const sha = (value: string) => /^[0-9a-f]{40}$/.test(value) && /[1-9a-f]/.test(value);
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;
type Checks = ReturnType<typeof createHotfixMergeChecks>;

/** Read-only, from a trusted checkout. Input identities are acquired by the protected caller, not from PR bodies. */
export async function verifyHotfixPublicationCandidate(input: {
  directory: string;
  binding: unknown;
  fixSha: string;
  publishedBaseSha: string;
  workflowSha: string;
  pullNumber: number;
  reviewedSha: string;
  mergeSha: string;
  forge: Pick<Forge, 'getPull' | 'branchTip'>;
  ci: Checks;
}) {
  const { directory, fixSha, publishedBaseSha, workflowSha, pullNumber, reviewedSha, mergeSha, forge, ci } = input;
  const binding = readHotfixWorker(input.binding);
  if (
    !binding ||
    !Number.isSafeInteger(pullNumber) ||
    pullNumber <= 0 ||
    ![fixSha, publishedBaseSha, workflowSha, reviewedSha, mergeSha].every(sha)
  )
    return blocked('hotfix_publication_identity_unverified');
  const { repository, branch, issue, baseSha } = binding;
  const plan = planHotfixFromGit({ directory, binding, fixSha, publishedBaseSha, reviewedSha });
  if (plan.status !== 'planned') return blocked('hotfix_publication_metadata_unverified');
  if (proveHotfixLineCi({ directory, workflowSha, baseSha, candidateSha: mergeSha }).status !== 'matched')
    return blocked('hotfix_publication_workflows_unverified');

  const git = (...args: string[]) => {
    const result = spawnSync('git', args, {
      cwd: directory,
      timeout: 10_000,
      maxBuffer: 8_192,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        PATH: '/usr/bin:/bin',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
      },
    });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  const chain = git('rev-list', '--parents', '-n', '1', mergeSha);
  const tree = git('rev-parse', '--verify', reviewedSha + '^{tree}');
  if (
    (chain !== mergeSha + ' ' + baseSha + ' ' + reviewedSha && chain !== mergeSha + ' ' + baseSha) ||
    !tree ||
    git('rev-parse', '--verify', mergeSha + '^{tree}') !== tree ||
    git('rev-parse', '--verify', 'refs/remotes/origin/' + branch + '^{commit}') !== mergeSha
  )
    return blocked('hotfix_publication_git_merge_unverified');

  async function exactForgeMerge() {
    const [tip, pr] = await Promise.all([forge.branchTip(repository, branch), forge.getPull(repository, pullNumber)]);
    return (
      tip === mergeSha &&
      pr?.number === pullNumber &&
      pr.state === 'closed' &&
      pr.merged === true &&
      pr.merge_commit_sha === mergeSha &&
      pr.head?.ref === agentBranch(issue) &&
      pr.head?.repo?.full_name?.toLowerCase() === repository &&
      pr.head.sha === reviewedSha &&
      pr.base?.ref === branch &&
      pr.base?.repo?.full_name?.toLowerCase() === repository
    );
  }
  try {
    if (!(await exactForgeMerge())) return blocked('hotfix_publication_forge_merge_unverified');
    const required = ci.required;
    const checks = await ci.readChecks(repository, mergeSha);
    const names = new Set(required.map(({ source, name }) => JSON.stringify([source, name])));
    if (
      !required.some((check) => check.source === 'forgejo') ||
      !required.some((check) => check.source === 'github-image') ||
      names.size !== required.length ||
      required.length !== checks.length ||
      checks.some(
        (check) =>
          !names.delete(JSON.stringify([check.source, check.name])) ||
          check.conclusion !== 'success' ||
          check.commitSha !== mergeSha,
      )
    )
      return blocked('hotfix_publication_ci_unverified');
    if (!(await exactForgeMerge())) return blocked('hotfix_publication_forge_merge_unverified');
    return {
      status: 'verified',
      repository,
      branch,
      issue,
      pullNumber,
      tag: plan.tag,
      fixSha,
      reviewedSha,
      mergeSha,
    } as const;
  } catch {
    return blocked('hotfix_publication_evidence_unavailable');
  }
}
