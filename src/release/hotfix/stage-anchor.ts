import { agentBranch } from '../../utils/bot-rules.ts';
import type { PullRequest } from '../../types/forge.ts';
import { planHotfixFromGit } from './patch-from-git.ts';
import type { HotfixStageReceipt } from './stage-receipt.ts';
import { hotfixPullMatches } from './worker.ts';

type Observation = {
  repository: string;
  tag: string;
  commitSha: string;
  published: boolean;
  draft: boolean;
  prerelease: boolean;
};

type Evidence = {
  readPull(number: number): Promise<PullRequest | null>;
  readBranch(ref: string): Promise<string | null>;
  readPublished(repository: string, tag: string): Promise<Observation | null>;
};

/** Read-only: corroborate staged Git and PR before an Actions run can record success. */
export async function verifyHotfixStageAnchor(directory: string, receipt: HotfixStageReceipt, evidence: Evidence) {
  const { binding, pullNumber, publishedBaseSha, fixSha, reviewedSha } = receipt;
  async function observe() {
    const [branch, head, pull] = await Promise.all([
      evidence.readBranch('refs/heads/' + binding.branch),
      evidence.readBranch('refs/heads/' + agentBranch(binding.issue)),
      evidence.readPull(pullNumber),
    ]);
    return (
      branch === binding.baseSha &&
      head === reviewedSha &&
      !!pull &&
      pull.base?.repo?.full_name?.toLowerCase() === binding.repository &&
      hotfixPullMatches(binding, pull, pullNumber, reviewedSha)
    );
  }
  try {
    if (!(await observe())) return false;
    const stable = await evidence.readPublished(binding.repository, binding.baseTag);
    if (
      !stable ||
      stable.repository !== binding.repository ||
      stable.tag !== binding.baseTag ||
      stable.commitSha !== publishedBaseSha ||
      stable.published !== true ||
      stable.draft !== false ||
      stable.prerelease !== false
    )
      return false;
    if (planHotfixFromGit({ directory, binding, publishedBaseSha, fixSha, reviewedSha }).status !== 'planned')
      return false;
    return await observe();
  } catch {
    return false;
  }
}
