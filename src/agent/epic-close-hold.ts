import type { JobStore, JobLedger } from '../store/jobs.ts';
import type { Forge, Issue } from '../types/forge.ts';
import type { DirectConfig, Logger } from '../types.ts';
import { ticketKey } from '../utils/keys.ts';
import { ledgerEpics } from './epic-sweep.ts';

// A repository holds Epic closure when it is in either hold set, so managed Epics behave like close-hold ones.
export function epicClosureHeld(config: DirectConfig, repository: string): boolean {
  const name = repository.toLowerCase();
  return config.epicCloseHoldRepos.has(name) || config.epicManagedRepos.has(name);
}

// These two internal merge-driven writes are guarded, not direct reviewer or forge-native closes.
export async function holdEpicMergeClose(
  config: DirectConfig,
  forge: Forge,
  jobs: JobLedger | null,
  repository: string,
  number: number,
  logger: Logger,
  observed?: Issue,
): Promise<boolean> {
  if (!epicClosureHeld(config, repository)) return false;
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
