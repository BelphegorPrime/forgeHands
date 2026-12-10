// Normalize Forgejo compare-file lists into strict `RiskChange[]` values.
// Text from the forge is untrusted: every path and status is validated before
// it reaches risk rules, and nothing but `path`/`previousPath`/`kind` survives.
import type { RiskChange, RiskChangeKind } from '../../agent/risk-rules.ts';

const COMPARE_STATUSES: Record<string, RiskChangeKind> = {
  added: 'added',
  modified: 'modified',
  deleted: 'deleted',
  renamed: 'renamed',
};

// A path from the forge is safe only if it is a non-empty string with no NUL,
// no leading `/` (absolute paths are rejected) and no `..` segment.
function isSafePath(value: unknown): value is string {
  if (typeof value !== 'string' || value === '') return false;
  if (value.includes('\0')) return false;
  if (value.startsWith('/')) return false;
  if (value.split('/').some((segment) => segment === '..')) return false;
  return true;
}

// Exported so the next task can reuse the same order. Missing previousPath
// sorts as empty string; code-unit comparison, not localeCompare.
export function compareChanges(a: RiskChange, b: RiskChange): number {
  if (a.path < b.path) return -1;
  if (a.path > b.path) return 1;
  const aPrev = a.previousPath ?? '';
  const bPrev = b.previousPath ?? '';
  if (aPrev < bPrev) return -1;
  if (aPrev > bPrev) return 1;
  return 0;
}

// True when both lists have the same length and, after sorting copies of both
// (the arguments themselves are never mutated) with compareChanges ordering,
// every pair matches on path, kind and previousPath.
export function sameChanges(a: RiskChange[], b: RiskChange[]): boolean {
  if (a.length !== b.length) return false;
  const aCopy = [...a].sort(compareChanges);
  const bCopy = [...b].sort(compareChanges);
  for (let i = 0; i < aCopy.length; i++) {
    if (aCopy[i].path !== bCopy[i].path) return false;
    if (aCopy[i].kind !== bCopy[i].kind) return false;
    if (aCopy[i].previousPath !== bCopy[i].previousPath) return false;
  }
  return true;
}

function normalize(files: unknown, statuses: Record<string, RiskChangeKind>): RiskChange[] | null {
  if (!Array.isArray(files)) return null;
  const result: RiskChange[] = [];
  for (const entry of files) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const proto = Object.getPrototypeOf(entry);
    if (proto !== Object.prototype && proto !== null) return null;
    const { filename, status, previous_filename } = entry as Record<string, unknown>;
    if (!isSafePath(filename)) return null;
    if (typeof status !== 'string' || !Object.hasOwn(statuses, status)) return null;
    const kind = statuses[status];
    if (kind === 'renamed') {
      if (!isSafePath(previous_filename) || previous_filename === filename) return null;
      result.push({ path: filename, previousPath: previous_filename, kind });
      continue;
    }
    // Any non-renamed entry: an absent previous_filename is the only safe
    // shape, even an empty or explicit undefined one is rejected.
    if (Object.hasOwn(entry, 'previous_filename')) return null;
    result.push({ path: filename, kind });
  }
  const paths = new Set<string>();
  const prevPaths = new Set<string>();
  for (const change of result) {
    if (paths.has(change.path)) return null;
    paths.add(change.path);
    if (change.previousPath !== undefined) {
      if (prevPaths.has(change.previousPath)) return null;
      prevPaths.add(change.previousPath);
    }
  }
  for (const change of result) {
    if (change.previousPath !== undefined && paths.has(change.previousPath)) return null;
  }
  return result.sort(compareChanges);
}

// The pull-files list API sends `changed` where the compare API sends `modified`,
// so listed files accept that extra status name too.
const LISTED_STATUSES: Record<string, RiskChangeKind> = {
  ...COMPARE_STATUSES,
  changed: 'modified',
};

export function normalizeCompareFiles(files: unknown): RiskChange[] | null {
  return normalize(files, COMPARE_STATUSES);
}

export function normalizeListedFiles(files: unknown): RiskChange[] | null {
  return normalize(files, LISTED_STATUSES);
}
