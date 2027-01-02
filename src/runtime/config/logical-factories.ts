import type { LogicalFactory } from '../../types/factory.ts';
import { isRecord } from '../../utils/records.ts';
import { positiveInt, REPO } from './primitives.ts';

// Logical factories (epic #1607, #1619) are operator-owned groups of repositories of one instance, each with its own start budget. They come
// from the trusted config file only. A repository belongs to at most one of them; a repository in none belongs to the legacy default factory,
// which has no budget of its own and keeps the global limits.

export const DEFAULT_FACTORY_ID = 'default';
const FACTORY_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const LOGICAL_KEYS = ['id', 'repositories', 'max_concurrent', 'max_starts_per_hour'];

export function parseLogicalFactories(raw: unknown): LogicalFactory[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('factory_profiles.logical_factories must be a list');
  const ids = new Set<string>();
  // The factory each repository is assigned to, so that a repository named twice is refused with both factories in the message.
  const assigned = new Map<string, string>();
  const factories: LogicalFactory[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) throw new Error('a logical factory must be a mapping');
    for (const key of Object.keys(entry))
      if (!LOGICAL_KEYS.includes(key)) throw new Error('a logical factory has an unsupported setting: ' + key);
    if (typeof entry.id !== 'string' || !FACTORY_ID.test(entry.id))
      throw new Error('a logical factory needs an id of lowercase letters, digits and dashes');
    const id = entry.id;
    if (id === DEFAULT_FACTORY_ID)
      throw new Error('the logical factory id default is reserved for repositories of no factory');
    if (ids.has(id)) throw new Error('logical factory ' + id + ' is defined twice');
    ids.add(id);
    const name = 'logical factory ' + id;
    if (!Array.isArray(entry.repositories) || entry.repositories.length === 0)
      throw new Error(name + ' needs a repositories list of at least one repository');
    const repositories: string[] = [];
    for (const value of entry.repositories) {
      if (typeof value !== 'string' || !REPO.test(value.toLowerCase()))
        throw new Error(name + ' lists a repository that is not of the form owner/repo');
      const repository = value.toLowerCase();
      // Two budgets for one repository would make its starts ambiguous, so the mapping is refused rather than resolved by order.
      const other = assigned.get(repository);
      if (other !== undefined)
        throw new Error('repository ' + repository + ' is assigned to logical factories ' + other + ' and ' + id);
      assigned.set(repository, id);
      repositories.push(repository);
    }
    factories.push({
      id,
      repositories,
      maxConcurrent: positiveInt(entry.max_concurrent, null, name + ' max_concurrent', 100),
      maxStartsPerHour: positiveInt(entry.max_starts_per_hour, null, name + ' max_starts_per_hour', 10000),
    });
  }
  return factories;
}

/**
 * Checked at the start, once the repositories and the global limits are known: a logical factory names only allowed repositories, and its
 * budget may only tighten the global hard limits, never raise them.
 */
export function assertLogicalFactories(
  factories: readonly LogicalFactory[],
  global: { allowedRepos: ReadonlySet<string>; maxConcurrent: number; maxRunsPerHour: number },
): void {
  for (const factory of factories) {
    const name = 'logical factory ' + factory.id;
    for (const repository of factory.repositories)
      if (!global.allowedRepos.has(repository))
        throw new Error(name + ' lists ' + repository + ', which is not in ALLOWED_REPOS');
    if (factory.maxConcurrent !== null && factory.maxConcurrent > global.maxConcurrent)
      throw new Error(name + ' may not raise max_concurrent above MAX_CONCURRENT');
    if (factory.maxStartsPerHour !== null && factory.maxStartsPerHour > global.maxRunsPerHour)
      throw new Error(name + ' may not raise max_starts_per_hour above MAX_RUNS_PER_HOUR');
  }
}
