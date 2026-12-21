// The repository engineering contract (#1616): a versioned file in the repository that adds requirements on top of the operator floor.
// It is read only from a pinned, trusted base commit, its values are names and numbers (never expressions or secrets), and it can only tighten.
import { parseDocument } from 'yaml';
import { decodeBase64, decodeKnowledgeText } from '../forge/knowledge.ts';
import type { Forge } from '../types/forge.ts';
import { isRecord } from '../utils/records.ts';

export const REPO_CONTRACT_PATH = '.forgehands/contract.yaml';
export const REPO_CONTRACT_VERSION = 1;
export const REPO_CONTRACT_MAX_BYTES = 64 * 1024;
const MAX_LIST = 50;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// Names such as `ci/schema` or `review:security`. Spaces, braces, dollar signs and quotes are refused, so no expression can hide in a name.
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const TOP_KEYS = ['version', 'required_checks', 'review_roles', 'thresholds', 'documentation'];
const THRESHOLD_KEYS = ['review_min_changed_files'];
const DOC_KEYS = ['path', 'covers'];

export type RepoContract = {
  version: typeof REPO_CONTRACT_VERSION;
  /** Check names that must pass before a merge; added to the operator floor. */
  requiredChecks: string[];
  /** Review roles that must review; added to the operator floor. */
  reviewRoles: string[];
  /** Review is required from this many changed files on; the stricter of the floor and the contract applies. */
  reviewMinChangedFiles?: number;
  /** Documentation files and the repository paths they describe; input for the drift check (#1617). */
  documentation: { path: string; covers: string[] }[];
};

/** What the operator sets (MERGE_POLICY and the trusted config file). The contract can only add to it. */
export type OperatorFloor = {
  requiredChecks: string[];
  reviewRoles: string[];
  reviewMinChangedFiles?: number;
};

/**
 * `absent`: no file at the pinned base, so the legacy behaviour holds. `unsupported`: the forge cannot read files, so the contract
 * is not consulted and the legacy behaviour holds. `invalid`: the file exists but cannot be trusted, which holds the merge for a human.
 */
export type ContractRead =
  | { status: 'absent' }
  | { status: 'unsupported' }
  | { status: 'valid'; contract: RepoContract }
  | { status: 'invalid'; reason: string };

export type EffectiveContract = {
  requiredChecks: string[];
  reviewRoles: string[];
  reviewMinChangedFiles?: number;
  /** Non-null when the contract exists but cannot be used: the floor still applies and the merge waits for a human. */
  hold: string | null;
};

type Parsed = { ok: true; contract: RepoContract } | { ok: false; reason: string };

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function nameList(raw: unknown, key: string): string[] | string {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_LIST) return key + '_invalid';
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !NAME.test(item)) return key + '_name_invalid';
    names.push(item);
  }
  return sortedUnique(names);
}

// A repository path: relative, forward slashes, no traversal and no control characters.
function repoPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 200) return null;
  if (value.startsWith('/') || value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value)) return null;
  if (value.split('/').some((part) => part === '' || part === '.' || part === '..')) return null;
  return value;
}

// Returns the code for the first key the schema does not name, so a typo fails loudly instead of being ignored.
function unknownKeys(record: Record<string, unknown>, allowed: string[]): string | null {
  return Object.keys(record).some((key) => !allowed.includes(key)) ? 'unknown_key' : null;
}

/** Parses and validates the contract text. Any failure names a code only, never the rejected value. */
export function parseRepoContract(text: string): Parsed {
  let raw: unknown;
  try {
    const document = parseDocument(text, { version: '1.2', schema: 'core', uniqueKeys: true });
    if (document.errors.length || document.warnings.length) return { ok: false, reason: 'yaml_invalid' };
    raw = document.toJS({ maxAliasCount: 0 });
  } catch {
    return { ok: false, reason: 'yaml_invalid' };
  }
  if (!isRecord(raw)) return { ok: false, reason: 'not_an_object' };
  if (raw.version !== REPO_CONTRACT_VERSION) return { ok: false, reason: 'unsupported_version' };
  const unknown = unknownKeys(raw, TOP_KEYS);
  if (unknown) return { ok: false, reason: unknown };

  const checks = nameList(raw.required_checks, 'required_checks');
  if (typeof checks === 'string') return { ok: false, reason: checks };
  const roles = nameList(raw.review_roles, 'review_roles');
  if (typeof roles === 'string') return { ok: false, reason: roles };

  let reviewMinChangedFiles: number | undefined;
  if (raw.thresholds !== undefined) {
    if (!isRecord(raw.thresholds)) return { ok: false, reason: 'thresholds_invalid' };
    const thresholdUnknown = unknownKeys(raw.thresholds, THRESHOLD_KEYS);
    if (thresholdUnknown) return { ok: false, reason: 'thresholds_' + thresholdUnknown };
    const min = raw.thresholds.review_min_changed_files;
    if (min !== undefined) {
      if (typeof min !== 'number' || !Number.isSafeInteger(min) || min < 1)
        return { ok: false, reason: 'threshold_invalid' };
      reviewMinChangedFiles = min;
    }
  }

  const documentation: RepoContract['documentation'] = [];
  if (raw.documentation !== undefined) {
    if (!Array.isArray(raw.documentation) || raw.documentation.length > MAX_LIST)
      return { ok: false, reason: 'documentation_invalid' };
    for (const entry of raw.documentation) {
      if (!isRecord(entry)) return { ok: false, reason: 'documentation_invalid' };
      const entryUnknown = unknownKeys(entry, DOC_KEYS);
      if (entryUnknown) return { ok: false, reason: 'documentation_' + entryUnknown };
      const path = repoPath(entry.path);
      if (path === null) return { ok: false, reason: 'documentation_path_invalid' };
      if (!Array.isArray(entry.covers) || entry.covers.length > MAX_LIST)
        return { ok: false, reason: 'documentation_covers_invalid' };
      const covers: string[] = [];
      for (const item of entry.covers) {
        const covered = repoPath(item);
        if (covered === null) return { ok: false, reason: 'documentation_covers_invalid' };
        covers.push(covered);
      }
      documentation.push({ path, covers: sortedUnique(covers) });
    }
  }

  const contract: RepoContract = {
    version: REPO_CONTRACT_VERSION,
    requiredChecks: checks,
    reviewRoles: roles,
    documentation,
  };
  if (reviewMinChangedFiles !== undefined) contract.reviewMinChangedFiles = reviewMinChangedFiles;
  return { ok: true, contract };
}

/**
 * Reads the contract at a pinned full commit. A branch name is refused: it can move between this read and the merge.
 * A failed read is `invalid`, so it holds the merge rather than silently dropping the contract.
 */
export async function readRepoContract(
  forge: Pick<Forge, 'readFile'>,
  repository: string,
  pinnedCommit: string,
): Promise<ContractRead> {
  if (!COMMIT.test(pinnedCommit)) return { status: 'invalid', reason: 'base_not_pinned' };
  if (typeof forge.readFile !== 'function') return { status: 'unsupported' };
  let entry: Awaited<ReturnType<NonNullable<Forge['readFile']>>>;
  try {
    entry = await forge.readFile(repository, REPO_CONTRACT_PATH, pinnedCommit);
  } catch {
    return { status: 'invalid', reason: 'read_failed' };
  }
  if (entry === null) return { status: 'absent' };
  const bytes = decodeBase64(entry.content);
  const text = bytes ? decodeKnowledgeText(bytes, REPO_CONTRACT_MAX_BYTES) : null;
  if (text === null) return { status: 'invalid', reason: 'not_text_or_too_large' };
  const parsed = parseRepoContract(text);
  return parsed.ok ? { status: 'valid', contract: parsed.contract } : { status: 'invalid', reason: parsed.reason };
}

/**
 * The requirements that apply to a review: the operator floor, plus whatever the trusted contract adds. Thresholds take the stricter
 * value. A contract that exists but is invalid leaves the floor in place and sets `hold`.
 */
export function composeRepoContract(floor: OperatorFloor, read: ContractRead): EffectiveContract {
  const base: EffectiveContract = {
    requiredChecks: sortedUnique(floor.requiredChecks),
    reviewRoles: sortedUnique(floor.reviewRoles),
    hold: null,
  };
  if (floor.reviewMinChangedFiles !== undefined) base.reviewMinChangedFiles = floor.reviewMinChangedFiles;
  switch (read.status) {
    case 'absent':
    case 'unsupported':
      return base;
    case 'invalid':
      return { ...base, hold: read.reason };
    case 'valid': {
      const { contract } = read;
      const merged: EffectiveContract = {
        requiredChecks: sortedUnique([...base.requiredChecks, ...contract.requiredChecks]),
        reviewRoles: sortedUnique([...base.reviewRoles, ...contract.reviewRoles]),
        hold: null,
      };
      const thresholds = [base.reviewMinChangedFiles, contract.reviewMinChangedFiles].filter(
        (value): value is number => value !== undefined,
      );
      if (thresholds.length) merged.reviewMinChangedFiles = Math.min(...thresholds);
      return merged;
    }
  }
}

/**
 * Reasons a candidate head weakens the contract that governs its own review (the base one). An empty list means the head
 * only keeps or adds requirements. The head never sets the requirements of its own review: this only tells the caller to hold.
 */
export function weakeningReasons(base: ContractRead, head: ContractRead): string[] {
  if (base.status !== 'valid') return [];
  const reasons: string[] = [];
  switch (head.status) {
    case 'absent':
      return ['contract_removed'];
    case 'unsupported':
    case 'invalid':
      return ['contract_unreadable'];
    case 'valid':
      break;
  }
  const governing = base.contract;
  const candidate = head.contract;
  if (governing.requiredChecks.some((name) => !candidate.requiredChecks.includes(name)))
    reasons.push('required_check_removed');
  if (governing.reviewRoles.some((role) => !candidate.reviewRoles.includes(role))) reasons.push('review_role_removed');
  if (governing.reviewMinChangedFiles !== undefined) {
    const headMin = candidate.reviewMinChangedFiles;
    if (headMin === undefined || headMin > governing.reviewMinChangedFiles) reasons.push('threshold_raised');
  }
  for (const mapping of governing.documentation) {
    const kept = candidate.documentation.find((item) => item.path === mapping.path);
    if (!kept) reasons.push('documentation_removed');
    else if (mapping.covers.some((path) => !kept.covers.includes(path))) reasons.push('documentation_coverage_removed');
  }
  return reasons;
}
