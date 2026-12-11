import { type DecodeResult, type Decoder, decodeIssue, decodeRecord } from '../utils/decoder.ts';

export type RcPlan = { repository: string; tag: string; sourceSha: string; artifactDigest: string };
export const RC_JOURNAL_VERSION = 1;

function decodeFields(input: Record<string, unknown>): DecodeResult<RcPlan> {
  const { repository, tag, sourceSha, artifactDigest } = input;
  if (typeof repository !== 'string') return decodeIssue('invalid_type', ['repository']);
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repository)) return decodeIssue('invalid_format', ['repository']);
  if (typeof tag !== 'string') return decodeIssue('invalid_type', ['tag']);
  if (!/^[a-z0-9_][a-z0-9_.-]{0,127}$/i.test(tag) || tag.endsWith('.') || tag.includes('..'))
    return decodeIssue('invalid_format', ['tag']);
  if (typeof sourceSha !== 'string') return decodeIssue('invalid_type', ['sourceSha']);
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sourceSha) || !/[1-9a-f]/.test(sourceSha))
    return decodeIssue('invalid_format', ['sourceSha']);
  if (typeof artifactDigest !== 'string') return decodeIssue('invalid_type', ['artifactDigest']);
  if (!/^sha256:[0-9a-f]{64}$/.test(artifactDigest)) return decodeIssue('invalid_format', ['artifactDigest']);
  return { ok: true, value: { repository: repository.toLowerCase(), tag, sourceSha, artifactDigest } };
}

// These decoders only check the boundary format. Whether the plan is eligible or conflicts is a caller decision.
export const decodeRcPlan: Decoder<RcPlan> = (input) => {
  const decoded = decodeRecord(input);
  if (!decoded.ok) return decoded;
  if (decoded.value.status !== 'planned') return decodeIssue('unexpected_value', ['status']);
  return decodeFields(decoded.value);
};

export const decodeRcJournalEntry: Decoder<RcPlan> = (input) => {
  const decoded = decodeRecord(input);
  if (!decoded.ok) return decoded;
  if (decoded.value.version !== RC_JOURNAL_VERSION) return decodeIssue('unexpected_value', ['version']);
  return decodeFields(decoded.value);
};
