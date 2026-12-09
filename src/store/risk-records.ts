import type { RiskRecord } from './jobs.ts';

const REPOSITORY = /^[a-z0-9._-]+\/[a-z0-9._-]+$/;
const SHA = /^[0-9a-f]{40,64}$/;
const POLICY_REVISION = /^[A-Za-z0-9._:-]{1,64}$/;
const ENTRY = /^[A-Za-z0-9._:/ -]+$/;
const MAX_ENTRIES = 50;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Parses a bounded string list: at most 50 strings, each 1 to 100 chars of the
 * allowlisted shape. Duplicates are dropped keeping the first occurrence; one
 * invalid element makes the whole list (and record) invalid.
 */
function parseEntries(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) return null;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length < 1 || entry.length > 100 || !ENTRY.test(entry)) return null;
    if (seen.has(entry)) continue;
    seen.add(entry);
    result.push(entry);
  }
  return result;
}

/**
 * Builds a RiskRecord from allowlisted keys only; unknown keys (including
 * inside `gates`) are dropped. Returns null for any invalid input and never throws:
 * a record is explanatory only and must not be trusted to authorize anything.
 */
export function sanitizeRiskRecord(value: unknown): RiskRecord | null {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const input = value as Record<string, unknown>;

    const repository = input.repository;
    if (
      typeof repository !== 'string' ||
      repository.length < 1 ||
      repository.length > 200 ||
      !REPOSITORY.test(repository)
    )
      return null;

    const pullRequest = input.pullRequest;
    if (typeof pullRequest !== 'number' || !Number.isSafeInteger(pullRequest) || pullRequest <= 0) return null;

    const assessedAt = input.assessedAt;
    if (typeof assessedAt !== 'number' || !Number.isSafeInteger(assessedAt) || assessedAt < 0) return null;

    const head = input.head;
    if (typeof head !== 'string' || !SHA.test(head)) return null;

    const mergeBase = input.mergeBase;
    if (mergeBase !== null && (typeof mergeBase !== 'string' || !SHA.test(mergeBase))) return null;

    const policyRevision = input.policyRevision;
    if (typeof policyRevision !== 'string' || !POLICY_REVISION.test(policyRevision)) return null;

    const mode = input.mode;
    if (mode !== 'advisory' && mode !== 'enforced') return null;

    const severity = input.severity;
    if (severity !== 'low' && severity !== 'elevated' && severity !== 'high' && severity !== 'unknown') return null;

    const gates = input.gates;
    if (!isPlainObject(gates)) return null;
    const requiredChecks = parseEntries(gates.requiredChecks);
    if (requiredChecks === null) return null;
    const migrationProofChecks = parseEntries(gates.migrationProofChecks);
    if (migrationProofChecks === null) return null;
    if (typeof gates.securityReview !== 'boolean' || typeof gates.human !== 'boolean') return null;

    const matchedRuleIds = parseEntries(input.matchedRuleIds);
    if (matchedRuleIds === null) return null;
    const missingEvidence = parseEntries(input.missingEvidence);
    if (missingEvidence === null) return null;

    return {
      repository,
      pullRequest,
      head,
      mergeBase: mergeBase as string | null,
      assessedAt,
      policyRevision,
      mode,
      severity,
      matchedRuleIds,
      gates: {
        requiredChecks,
        migrationProofChecks,
        securityReview: gates.securityReview,
        human: gates.human,
      },
      missingEvidence,
    };
  } catch {
    return null;
  }
}
