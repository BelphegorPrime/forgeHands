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

function normalize(
  files: unknown,
  statuses: Record<string, RiskChangeKind>,
): RiskChange[] | null {
  if (!Array.isArray(files)) return null;
  const result: RiskChange[] = [];
  for (const entry of files) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const { filename, status, previous_filename } = entry as Record<string, unknown>;
    if (!isSafePath(filename)) return null;
    if (typeof status !== 'string' || !Object.hasOwn(statuses, status)) return null;
    const kind = statuses[status];
    if (kind === 'renamed') {
      if (!isSafePath(previous_filename) || previous_filename === filename) return null;
      result.push({ path: filename, previousPath: previous_filename, kind });
      continue;
    }
    // Any non-renamed entry: an empty or absent previous_filename is fine,
    // anything else (a non-empty string or a non-string) is rejected.
    if (previous_filename !== undefined && (typeof previous_filename !== 'string' || previous_filename !== '')) {
      return null;
    }
    result.push({ path: filename, kind });
  }
  return result;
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
