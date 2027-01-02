import { DEFAULT_FACTORY_ID } from '../runtime/config/logical-factories.ts';
import type { FactoryProfiles, LogicalFactory } from '../types/factory.ts';
import type { Job } from '../types.ts';

// The logical factory budgets (epic #1607, #1619). A run belongs to the factory it started under, and that pin is kept on the job, so a
// repository moved to another factory leaves its running jobs where they are and they keep counting against the old factory until they end.

export function logicalFactoryOf(
  profiles: FactoryProfiles | undefined,
  repository: string,
): LogicalFactory | undefined {
  const name = repository.toLowerCase();
  return profiles?.logicalFactories.find((factory) => factory.repositories.includes(name));
}

/** The factory a job counts against. A job without a pin (the default factory, or a ledger from before logical factories) counts as the default. */
export function factoryIdOf(job: Pick<Job, 'logical_factory'>): string {
  return job.logical_factory ?? DEFAULT_FACTORY_ID;
}

/** Records the factory a run starts under. A repository of no factory leaves the job without a pin, so a legacy ledger stays unchanged. */
export function pinLogicalFactory(job: Job, profiles: FactoryProfiles | undefined): void {
  const factory = logicalFactoryOf(profiles, job.event.repository.full_name);
  if (factory) job.logical_factory = factory.id;
  else delete job.logical_factory;
}

/**
 * The budget of a logical factory for a job that would start now: its own concurrency, then its starts of the last hour. Null when the
 * factory has room, or when the job has no factory. Other factories are not looked at, so an exhausted one never holds another.
 */
export function logicalFactoryHold(
  factory: LogicalFactory | undefined,
  jobs: readonly Job[],
  running: readonly Job[],
  now: number,
): { reason: 'concurrency' | 'hourly'; scope: 'factory'; factory: string } | null {
  if (!factory) return null;
  if (
    factory.maxConcurrent !== null &&
    running.filter((job) => factoryIdOf(job) === factory.id).length >= factory.maxConcurrent
  )
    return { reason: 'concurrency', scope: 'factory', factory: factory.id };
  if (
    factory.maxStartsPerHour !== null &&
    jobs.filter((job) => job.started && job.started > now - 3600000 && factoryIdOf(job) === factory.id).length >=
      factory.maxStartsPerHour
  )
    return { reason: 'hourly', scope: 'factory', factory: factory.id };
  return null;
}

/** The status of each logical factory: its budget and what it uses now. Empty when none is configured, so the status stays unchanged. */
export function logicalFactoryUsage(profiles: FactoryProfiles | undefined, jobs: readonly Job[], now: number) {
  return (profiles?.logicalFactories ?? []).map((factory) => ({
    id: factory.id,
    repositories: [...factory.repositories],
    max_concurrent: factory.maxConcurrent,
    max_starts_per_hour: factory.maxStartsPerHour,
    running: jobs.filter((job) => job.status === 'running' && factoryIdOf(job) === factory.id).length,
    started_last_hour: jobs.filter(
      (job) => job.started && job.started > now - 3600000 && factoryIdOf(job) === factory.id,
    ).length,
  }));
}
