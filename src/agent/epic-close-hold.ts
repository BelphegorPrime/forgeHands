import type { JobStore } from '../store/jobs.ts';
import type { Forge, Issue } from '../types/forge.ts';
import type { DirectConfig, Logger } from '../types.ts';
import { ticketKey } from '../utils/keys.ts';
import { ledgerEpics } from './epic-sweep.ts';

// These two internal merge-driven writes are guarded, not direct reviewer or forge-native closes.
export async function holdEpicMergeClose(
  config: DirectConfig,
  forge: Forge,
  jobs: JobStore | null,
  repository: string,
  number: number,
  logger: Logger,
  observed?: Issue,
): Promise<boolean> {
  if (!config.epicCloseHoldRepos.has(repository.toLowerCase())) return false;
  try {
    if (
      jobs &&
      (jobs.epicSweeps.has(ticketKey(repository, number)) || ledgerEpics(config, jobs, repository).numbers.has(number))
    )
      return true;
    const issue = observed ?? (await forge.getIssue(repository, number));
    if (
      issue?.number === number &&
      issue.state === 'open' &&
      !issue.pull_request &&
      Array.isArray(issue.labels) &&
      issue.labels.every((label) => typeof label?.name === 'string' && label.name.trim())
    ) {
      return issue.labels.some((label) => config.epicLabels.has(label.name));
    }
  } catch {
    // An unavailable classification is not evidence that the issue is ordinary.
  }
  logger.error(repository + '#' + number + ': holding merge-driven close; Epic classification unavailable');
  return true;
}
