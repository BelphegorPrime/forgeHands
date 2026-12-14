// Normalize Forgejo compare-file lists into strict `RiskChange[]` values.
// Text from the forge is untrusted: every path and status is validated before
// it reaches risk rules, and nothing but `path`/`previousPath`/`kind` survives.
import type { RiskChange, RiskChangeKind, RiskDiff } from '../../agent/risk-rules.ts';
import type { Transport } from '../../types/forge.ts';
import { type Decoder, decodeIssue } from '../../utils/decoder.ts';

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

function decodeFileList(statuses: Record<string, RiskChangeKind>): Decoder<RiskChange[]> {
  return (files) => {
    if (!Array.isArray(files)) return decodeIssue('invalid_type');
    const changes: RiskChange[] = [];
    for (const [index, raw] of files.entries()) {
      const entry: unknown = raw;
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
        return decodeIssue('invalid_type', [index]);
      const proto = Object.getPrototypeOf(entry);
      if (proto !== Object.prototype && proto !== null) return decodeIssue('invalid_type', [index]);
      const { filename, status, previous_filename } = entry as Record<string, unknown>;
      if (!isSafePath(filename)) return decodeIssue('invalid_format', [index, 'filename']);
      if (typeof status !== 'string' || !Object.hasOwn(statuses, status))
        return decodeIssue('unexpected_value', [index, 'status']);
      const kind = statuses[status];
      if (kind === 'renamed') {
        if (!isSafePath(previous_filename) || previous_filename === filename)
          return decodeIssue('invalid_format', [index, 'previous_filename']);
        changes.push({ path: filename, previousPath: previous_filename, kind });
        continue;
      }
      // A non-renamed entry must omit previous_filename, even if its value is empty or undefined.
      if (Object.hasOwn(entry, 'previous_filename'))
        return decodeIssue('unexpected_value', [index, 'previous_filename']);
      changes.push({ path: filename, kind });
    }
    return { ok: true, value: changes };
  };
}

function coherentChanges(result: RiskChange[]): RiskChange[] | null {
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

const decodeCompareFiles = decodeFileList(COMPARE_STATUSES);
const decodeListedFiles = decodeFileList(LISTED_STATUSES);

export function normalizeCompareFiles(files: unknown): RiskChange[] | null {
  const decoded = decodeCompareFiles(files);
  return decoded.ok ? coherentChanges(decoded.value) : null;
}

export function normalizeListedFiles(files: unknown): RiskChange[] | null {
  const decoded = decodeListedFiles(files);
  return decoded.ok ? coherentChanges(decoded.value) : null;
}

const PAGE_SIZE = 50;
const PAGE_CAP = 20;
const UNVERIFIED = 'unverified Forgejo diff';

function isSha(value: unknown): value is string {
  return typeof value === 'string' && value.length === 40 && /^[a-f0-9]+$/i.test(value);
}

type PullSnapshot = { sha: string; mergeBase: string; count: number };

const decodePullSnapshot: Decoder<PullSnapshot> = (value) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return decodeIssue('invalid_type');
  const { head: ref, merge_base, changed_files } = value as Record<string, unknown>;
  if (typeof ref !== 'object' || ref === null || Array.isArray(ref)) return decodeIssue('invalid_type', ['head']);
  const sha = (ref as Record<string, unknown>).sha;
  if (!isSha(sha)) return decodeIssue('invalid_format', ['head', 'sha']);
  if (!isSha(merge_base)) return decodeIssue('invalid_format', ['merge_base']);
  if (
    typeof changed_files !== 'number' ||
    !Number.isInteger(changed_files) ||
    changed_files < 0 ||
    changed_files > PAGE_SIZE * PAGE_CAP
  )
    return decodeIssue('invalid_format', ['changed_files']);
  return { ok: true, value: { sha, mergeBase: merge_base, count: changed_files } };
};

function pullSnapshot(value: unknown, head: string): PullSnapshot | null {
  const decoded = decodePullSnapshot(value);
  return decoded.ok && decoded.value.sha === head ? decoded.value : null;
}

// Only the pinned compare can supply risk evidence. The mutable PR file list
// independently checks completeness; a changed snapshot or ambiguous page fails closed.
export async function readForgejoRiskDiff(
  call: Transport,
  repository: string,
  number: number,
  head: string,
): Promise<RiskDiff> {
  const unknown: RiskDiff = { status: 'unknown', reason: UNVERIFIED };
  if (!isSha(head) || !Number.isSafeInteger(number) || number <= 0) return unknown;
  const pull = '/pulls/' + number;
  try {
    const start = pullSnapshot(await call(repository, 'GET', pull), head);
    if (!start) return unknown;
    const { mergeBase, count } = start;
    const compare = await call(repository, 'GET', '/compare/' + mergeBase + '...' + head + '?files=true');
    const comparedFiles: unknown = compare?.files;
    if (!Array.isArray(comparedFiles) || comparedFiles.length !== count) return unknown;
    const changes = normalizeCompareFiles(comparedFiles);
    if (changes === null) return unknown;

    const files: unknown[] = [];
    for (let page = 1; page <= PAGE_CAP && files.length < count; page++) {
      const entries: unknown = await call(repository, 'GET', pull + '/files?limit=' + PAGE_SIZE + '&page=' + page);
      if (
        !Array.isArray(entries) ||
        entries.length === 0 ||
        entries.length > PAGE_SIZE ||
        files.length + entries.length > count
      )
        return unknown;
      files.push(...entries);
    }
    const listed = normalizeListedFiles(files);
    if (listed === null || !sameChanges(changes, listed)) return unknown;
    const end = pullSnapshot(await call(repository, 'GET', pull), head);
    if (!end || end.mergeBase !== mergeBase || end.count !== count) return unknown;
    return { status: 'complete', head, mergeBase, changes };
  } catch {
    // Report transport errors separately from incomplete evidence. Never return the exception.
    return { status: 'unknown', reason: UNVERIFIED, readFailure: 'transport' };
  }
}
