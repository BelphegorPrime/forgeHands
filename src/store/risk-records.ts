import { z } from 'zod';
import { type Decoder, type DecodeResult, decodeIssue, decodeWith } from '../utils/decoder.ts';
import type { RiskRecord } from './jobs.ts';

const REPOSITORY = /^[a-z0-9._-]+\/[a-z0-9._-]+$/;
const SHA = /^[0-9a-f]{40,64}$/;
const POLICY_REVISION = /^[A-Za-z0-9._:-]{1,64}$/;
const ENTRY = /^[A-Za-z0-9._:/ -]+$/;
const MAX_ENTRIES = 50;

function isPlainObject(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Every field reports invalid_format when it is wrong, as the hand-written decoder did; zod's own type code is not used.
const formatted = <T>(schema: z.ZodType<T>) =>
  z
    .unknown()
    .superRefine((value, ctx) => {
      if (!schema.safeParse(value).success)
        ctx.addIssue({ code: 'custom', message: 'invalid_format', params: { decode: 'invalid_format' } });
    })
    .pipe(schema);

// A value that fails `valid` is reported with `decode` and the rest of the schema is not read, as a hand check would stop there.
const guarded = <T>(
  schema: z.ZodType<T>,
  valid: (value: unknown) => boolean,
  decode: 'invalid_format' | 'invalid_type',
) =>
  z
    .unknown()
    .superRefine((value, ctx) => {
      if (!valid(value)) ctx.addIssue({ code: 'custom', message: decode, params: { decode } });
    })
    .pipe(schema);

const repository = formatted(z.string().min(1).max(200).regex(REPOSITORY));
const pullRequest = formatted(z.int().positive());
const assessedAt = formatted(z.int().nonnegative());
const sha = formatted(z.string().regex(SHA));
const policyRevision = formatted(z.string().regex(POLICY_REVISION));
const entry = formatted(z.string().min(1).max(100).regex(ENTRY));

// Duplicate entries are dropped in first-seen order; an invalid item rejects the entire list, and an over-long list is refused before its items are read.
const entries = guarded(
  z.array(entry).transform((list) => [...new Set(list)]),
  (value) => !Array.isArray(value) || value.length <= MAX_ENTRIES,
  'invalid_format',
);

const gates = guarded(
  z.object({
    requiredChecks: entries,
    migrationProofChecks: entries,
    securityReview: z.boolean(),
    human: z.boolean(),
  }),
  isPlainObject,
  'invalid_type',
);

// Risk records contain explanatory data, not evidence that authorizes anything.
const riskSchema = z.object({
  repository,
  pullRequest,
  assessedAt,
  head: sha,
  mergeBase: formatted(sha.nullable()),
  policyRevision,
  mode: z.enum(['advisory', 'enforced']),
  severity: z.enum(['low', 'elevated', 'high', 'unknown']),
  gates,
  matchedRuleIds: entries,
  missingEvidence: entries,
});

// The hand-written decoder stopped at its first issue; the caller sees the same single issue.
function firstIssue<T>(decode: Decoder<T>): Decoder<T> {
  return (input): DecodeResult<T> => {
    const result = decode(input);
    return result.ok ? result : { ok: false, issues: result.issues.slice(0, 1) };
  };
}

const decodeRisk = firstIssue(decodeWith(riskSchema));

export const decodeRiskRecord: Decoder<RiskRecord> = (value) => {
  try {
    return decodeRisk(value);
  } catch {
    return decodeIssue('invalid_type');
  }
};

// Keep the original API for callers that only need success or rejection.
export function sanitizeRiskRecord(value: unknown): RiskRecord | null {
  const decoded = decodeRiskRecord(value);
  return decoded.ok ? decoded.value : null;
}
