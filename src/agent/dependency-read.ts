import type { Forge, Issue } from '../types/forge.ts';

export type DependencyBlocker = { ref: string | null; reason: 'open' | 'unauthorized' | 'unknown' };

const REPO = /^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+$/;

export async function readDependencyBlockers(
  forge: Forge,
  allowedRepos: ReadonlySet<string>,
  repository: string,
  number: number,
): Promise<DependencyBlocker[]> {
  const listed = await forge.dependencies(repository, number);
  if (!Array.isArray(listed)) throw new Error('dependency list is not an array');
  const source = repository.trim().toLowerCase();
  const lookups = new Map<string, Promise<Issue>>();
  const result: DependencyBlocker[] = [];
  for (const element of listed) {
    const n = element?.number;
    if (!Number.isSafeInteger(n) || n <= 0) {
      result.push({ ref: null, reason: 'unknown' });
      continue;
    }
    let repo: string;
    if (element.dependencyRepository === undefined) repo = source;
    else if (typeof element.dependencyRepository === 'string') {
      repo = element.dependencyRepository.trim().toLowerCase();
      if (!REPO.test(repo)) {
        result.push({ ref: null, reason: 'unknown' });
        continue;
      }
    } else {
      result.push({ ref: null, reason: 'unknown' });
      continue;
    }
    const key = `${repo}#${n}`;
    if (repo !== source && !allowedRepos.has(repo)) {
      result.push({ ref: null, reason: 'unauthorized' });
      continue;
    }
    if (repo === source) {
      if (element.state === 'open') result.push({ ref: key, reason: 'open' });
      else if (element.state !== 'closed') result.push({ ref: key, reason: 'unknown' });
      continue;
    }
    if (!lookups.has(key))
      lookups.set(
        key,
        Promise.resolve().then(() => forge.getIssue(repo, n)),
      );
    try {
      const target = await lookups.get(key)!;
      if (target.number !== n || (target.state !== 'open' && target.state !== 'closed'))
        result.push({ ref: key, reason: 'unknown' });
      else if (target.state === 'open') result.push({ ref: key, reason: 'open' });
    } catch {
      result.push({ ref: key, reason: 'unknown' });
    }
  }
  const order = { open: 0, unauthorized: 1, unknown: 2 };
  const unique = new Map(result.map((item) => [`${item.ref ?? ''}\0${item.reason}`, item]));
  return [...unique.values()].sort((a, b) => {
    if (a.ref !== null && b.ref !== null)
      return a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : order[a.reason] - order[b.reason];
    if (a.ref !== null) return -1;
    if (b.ref !== null) return 1;
    return order[a.reason] - order[b.reason];
  });
}
