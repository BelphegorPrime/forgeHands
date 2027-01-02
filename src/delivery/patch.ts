// Stage one of the Git delivery publisher (ticket #1612). Nothing calls this module at runtime yet: it is validated in isolation.

export interface DeliveryPatchPolicy {
  /** Operator-owned scope: an exact file path, or a directory prefix ending in "/". Every path of the patch must match one. */
  allowedPaths: readonly string[];
  maxPatchBytes: number;
  maxFiles: number;
}

/** One path the patch changes, after renames are split into a deletion and an addition. */
export interface PatchEntry {
  path: string;
  status: 'A' | 'M' | 'D';
  /** The file mode an added or deleted file declares. Absent for a modification and for a rename, whose mode the apply result decides. */
  mode?: FileMode;
}

export type PatchResult = { status: 'valid'; entries: PatchEntry[] } | { status: 'rejected'; reason: string };

type FileMode = '100644' | '100755';
/** The only modes a text file may have; a symlink (120000) or a submodule (160000) is refused. */
function fileMode(value: string): FileMode | undefined {
  switch (value) {
    case '100644':
      return '100644';
    case '100755':
      return '100755';
    default:
      return undefined;
  }
}
const maxPathBytes = 1024;
const rejected = (reason: string) => ({ status: 'rejected', reason }) as const;

/** A repository path that can never reach outside the checkout or into Git's own metadata. */
export function isSafeRepositoryPath(path: string): boolean {
  if (typeof path !== 'string' || !path || Buffer.byteLength(path) > maxPathBytes) return false;
  // Quoting, backslashes and control characters are how Git paths are made ambiguous; none of them is needed.
  if (/[\x00-\x1f\x7f"\\]/.test(path) || path.startsWith('/')) return false;
  return path.split('/').every((part) => {
    if (part === '' || part === '.' || part === '..') return false;
    // `.git` and Git's special files are refused under any name case and with trailing dots or spaces (NTFS tricks).
    const name = part.toLowerCase().replace(/[. ]+$/, '');
    return name !== '.git' && name !== '.gitmodules' && name !== '.gitattributes';
  });
}

/** Whether a path is inside the scope. A scope entry is an exact file or a directory prefix ending in "/". */
export function isInScope(path: string, allowedPaths: readonly string[]): boolean {
  return allowedPaths.some((entry) => (entry.endsWith('/') ? path.startsWith(entry) : path === entry));
}

/**
 * Checks a git diff (as `git diff --no-renames` would write it, renames allowed) against the policy.
 * Binary content, mode changes, symlinks, submodules and copies are refused outright, so the only
 * changes that reach Git are plain text files, new or deleted files and renames inside the scope.
 */
export function parseDeliveryPatch(text: string, policy: DeliveryPatchPolicy): PatchResult {
  if (Buffer.byteLength(text) > policy.maxPatchBytes) return rejected('patch_too_large');
  if (!text.startsWith('diff --git ')) return rejected('patch_empty_or_preamble');
  if (text.includes('\0')) return rejected('patch_binary_refused');
  if (policy.allowedPaths.length === 0 || !policy.allowedPaths.every((entry) => isSafeScopeEntry(entry)))
    return rejected('scope_invalid');

  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const sections: string[][] = [];
  for (const line of lines) {
    if (line.startsWith('diff --git ')) sections.push([line]);
    else sections.at(-1)?.push(line);
  }
  if (sections.length === 0 || sections.length > policy.maxFiles) return rejected('patch_file_count');

  const entries: PatchEntry[] = [];
  for (const section of sections) {
    const result = parseSection(section);
    if (result.status === 'rejected') return result;
    entries.push(...result.entries);
  }

  const seen = new Set<string>();
  for (const entry of entries) {
    if (!isSafeRepositoryPath(entry.path)) return rejected('path_unsafe');
    if (!isInScope(entry.path, policy.allowedPaths)) return rejected('path_out_of_scope');
    // Two paths that differ only in case collide on case-insensitive filesystems, where a checkout would merge them.
    const key = entry.path.toLowerCase();
    if (seen.has(key)) return rejected('path_duplicate');
    seen.add(key);
  }
  return { status: 'valid', entries };
}

function isSafeScopeEntry(entry: string): boolean {
  if (entry.endsWith('/')) return isSafeRepositoryPath(entry.slice(0, -1));
  return isSafeRepositoryPath(entry);
}

function parseSection(section: string[]): PatchResult {
  const header = section[0].slice('diff --git '.length);
  if (!header.startsWith('a/')) return rejected('patch_header_unsupported');
  // Git writes "a/P b/P". Splitting on the length keeps a path with spaces unambiguous.
  const rest = header.slice(2);
  const half = (rest.length - 3) / 2;
  const sameName = Number.isInteger(half) && half > 0 && rest === rest.slice(0, half) + ' b/' + rest.slice(0, half);
  const headerPath = sameName ? rest.slice(0, half) : null;

  let mode: FileMode | undefined;
  let kind: 'add' | 'delete' | 'modify' | 'rename' = 'modify';
  let renameFrom: string | undefined;
  let renameTo: string | undefined;
  let minus: string | undefined;
  let plus: string | undefined;
  let hunks = false;
  for (const line of section.slice(1)) {
    if (line.startsWith('@@')) {
      hunks = true;
      continue;
    }
    if (hunks) {
      if (!/^[ +\-\\]/.test(line)) return rejected('patch_malformed');
      continue;
    }
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch'))
      return rejected('patch_binary_refused');
    if (line.startsWith('old mode ') || line.startsWith('new mode ')) return rejected('patch_mode_change_refused');
    if (line.startsWith('copy ') || line.startsWith('dissimilarity index ')) return rejected('patch_copy_refused');
    if (line.startsWith('index ') || line.startsWith('similarity index ')) continue;
    if (line.startsWith('new file mode ') || line.startsWith('deleted file mode ')) {
      const value = fileMode(line.slice(line.indexOf('mode ') + 5));
      if (value === undefined) return rejected('patch_mode_refused');
      if (mode !== undefined) return rejected('patch_header_unsupported');
      mode = value;
      kind = line.startsWith('new file') ? 'add' : 'delete';
      continue;
    }
    if (line.startsWith('rename from ')) {
      renameFrom = line.slice('rename from '.length);
      kind = 'rename';
      continue;
    }
    if (line.startsWith('rename to ')) {
      renameTo = line.slice('rename to '.length);
      kind = 'rename';
      continue;
    }
    if (line.startsWith('--- ')) {
      minus = stripTab(line.slice(4));
      continue;
    }
    if (line.startsWith('+++ ')) {
      plus = stripTab(line.slice(4));
      continue;
    }
    return rejected('patch_header_unsupported');
  }

  // The header names both sides, and the ---/+++ lines must agree with it, so a header alone cannot hide a path.
  const fromMinus = minus === undefined ? undefined : minus === '/dev/null' ? null : prefixed(minus, 'a/');
  const fromPlus = plus === undefined ? undefined : plus === '/dev/null' ? null : prefixed(plus, 'b/');
  if (minus !== undefined && fromMinus === undefined) return rejected('patch_header_unsupported');
  if (plus !== undefined && fromPlus === undefined) return rejected('patch_header_unsupported');

  if (kind === 'rename') {
    if (renameFrom === undefined || renameTo === undefined || renameFrom === renameTo)
      return rejected('patch_header_unsupported');
    if (header !== 'a/' + renameFrom + ' b/' + renameTo) return rejected('patch_header_unsupported');
    if ((fromMinus !== undefined && fromMinus !== renameFrom) || (fromPlus !== undefined && fromPlus !== renameTo))
      return rejected('patch_header_unsupported');
    return {
      status: 'valid',
      entries: [
        { path: renameFrom, status: 'D' },
        { path: renameTo, status: 'A' },
      ],
    };
  }
  if (headerPath === null) return rejected('patch_header_unsupported');
  if (kind === 'add') {
    if (
      mode === undefined ||
      (fromMinus !== null && fromMinus !== undefined) ||
      (plus !== undefined && fromPlus !== headerPath)
    )
      return rejected('patch_header_unsupported');
    return { status: 'valid', entries: [{ path: headerPath, status: 'A', mode }] };
  }
  if (kind === 'delete') {
    if (
      mode === undefined ||
      (fromPlus !== null && fromPlus !== undefined) ||
      (minus !== undefined && fromMinus !== headerPath)
    )
      return rejected('patch_header_unsupported');
    return { status: 'valid', entries: [{ path: headerPath, status: 'D', mode }] };
  }
  if ((minus !== undefined && fromMinus !== headerPath) || (plus !== undefined && fromPlus !== headerPath))
    return rejected('patch_header_unsupported');
  return { status: 'valid', entries: [{ path: headerPath, status: 'M' }] };
}

function stripTab(value: string): string {
  // Git adds one tab after a name that contains a space; it is not part of the name.
  return value.endsWith('\t') ? value.slice(0, -1) : value;
}

function prefixed(value: string, prefix: 'a/' | 'b/'): string | undefined {
  return value.startsWith(prefix) ? value.slice(2) : undefined;
}
