import { type DecodeResult, type Decoder, decodeIssue } from '../utils/decoder.ts';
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

// Duplicate entries are dropped in first-seen order; an invalid item rejects the entire list.
function decodeEntries(value: unknown, path: readonly string[]): DecodeResult<string[]> {
  if (!Array.isArray(value)) return decodeIssue('invalid_type', path);
  if (value.length > MAX_ENTRIES) return decodeIssue('invalid_format', path);
  const seen = new Set<string>();
  let index = 0;
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length < 1 || entry.length > 100 || !ENTRY.test(entry))
      return decodeIssue('invalid_format', [...path, index]);
    seen.add(entry);
    index++;
  }
  return { ok: true, value: [...seen] };
}

// Risk records contain explanatory data, not evidence that authorizes anything.
export const decodeRiskRecord: Decoder<RiskRecord> = (value) => {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return decodeIssue('invalid_type');
    const input = value as Record<string, unknown>;

    const repository = input.repository;
    if (
      typeof repository !== 'string' ||
      repository.length < 1 ||
      repository.length > 200 ||
      !REPOSITORY.test(repository)
    )
      return decodeIssue('invalid_format', ['repository']);

    const pullRequest = input.pullRequest;
    if (typeof pullRequest !== 'number' || !Number.isSafeInteger(pullRequest) || pullRequest <= 0)
      return decodeIssue('invalid_format', ['pullRequest']);

    const assessedAt = input.assessedAt;
    if (typeof assessedAt !== 'number' || !Number.isSafeInteger(assessedAt) || assessedAt < 0)
      return decodeIssue('invalid_format', ['assessedAt']);

    const head = input.head;
    if (typeof head !== 'string' || !SHA.test(head)) return decodeIssue('invalid_format', ['head']);

    const mergeBase = input.mergeBase;
    if (mergeBase !== null && (typeof mergeBase !== 'string' || !SHA.test(mergeBase)))
      return decodeIssue('invalid_format', ['mergeBase']);

    const policyRevision = input.policyRevision;
    if (typeof policyRevision !== 'string' || !POLICY_REVISION.test(policyRevision))
      return decodeIssue('invalid_format', ['policyRevision']);

    const mode = input.mode;
    if (mode !== 'advisory' && mode !== 'enforced') return decodeIssue('unexpected_value', ['mode']);

    const severity = input.severity;
    if (severity !== 'low' && severity !== 'elevated' && severity !== 'high' && severity !== 'unknown')
      return decodeIssue('unexpected_value', ['severity']);

    const gates = input.gates;
    if (!isPlainObject(gates)) return decodeIssue('invalid_type', ['gates']);
    const requiredChecks = decodeEntries(gates.requiredChecks, ['gates', 'requiredChecks']);
    if (!requiredChecks.ok) return requiredChecks;
    const migrationProofChecks = decodeEntries(gates.migrationProofChecks, ['gates', 'migrationProofChecks']);
    if (!migrationProofChecks.ok) return migrationProofChecks;
    if (typeof gates.securityReview !== 'boolean') return decodeIssue('invalid_type', ['gates', 'securityReview']);
    if (typeof gates.human !== 'boolean') return decodeIssue('invalid_type', ['gates', 'human']);

    const matchedRuleIds = decodeEntries(input.matchedRuleIds, ['matchedRuleIds']);
    if (!matchedRuleIds.ok) return matchedRuleIds;
    const missingEvidence = decodeEntries(input.missingEvidence, ['missingEvidence']);
    if (!missingEvidence.ok) return missingEvidence;

    return {
      ok: true,
      value: {
        repository,
        pullRequest,
        head,
        mergeBase,
        assessedAt,
        policyRevision,
        mode,
        severity,
        matchedRuleIds: matchedRuleIds.value,
        gates: {
          requiredChecks: requiredChecks.value,
          migrationProofChecks: migrationProofChecks.value,
          securityReview: gates.securityReview,
          human: gates.human,
        },
        missingEvidence: missingEvidence.value,
      },
    };
  } catch {
    return decodeIssue('invalid_type');
  }
};

// Keep the original API for callers that only need success or rejection.
export function sanitizeRiskRecord(value: unknown): RiskRecord | null {
  const decoded = decodeRiskRecord(value);
  return decoded.ok ? decoded.value : null;
}
