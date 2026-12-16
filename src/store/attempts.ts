import { z } from 'zod';
import type { AttemptRecord } from '../types.ts';
import { ATTEMPT_ID_MAX, REVIEW_VERDICTS } from '../types.ts';
import { type DecodeIssue, type Decoder, decodeWith } from '../utils/decoder.ts';

// Every field reports invalid_format when it is wrong, as the hand-written decoder did; zod's own type code is not used.
const formatted = <T>(schema: z.ZodType<T>) =>
  z
    .unknown()
    .superRefine((value, ctx) => {
      if (!schema.safeParse(value).success)
        ctx.addIssue({ code: 'custom', message: 'invalid_format', params: { decode: 'invalid_format' } });
    })
    .pipe(schema);

const ATTEMPT_ID = /^[A-Za-z0-9._:/#@+ -]+$/;
const attemptId = z.string().min(1).max(ATTEMPT_ID_MAX).regex(ATTEMPT_ID);
// RevertKeeper uses repository!pr<number>:<route>:<sha8>. Keep the exception local to jobKey.
const jobKey = z
  .string()
  .refine(
    (value) =>
      attemptId.safeParse(value).success ||
      (attemptId.safeParse(value.replace('!', '#')).success && /^[^!]+!pr[1-9]\d*:.+:[0-9a-f]{8}$/i.test(value)),
  );
const count = z.int().nonnegative();
const amount = z.number().finite().nonnegative();

const tokens = z.object({
  prompt: formatted(amount),
  completion: formatted(amount),
  cache_read: formatted(amount),
  cache_write: formatted(amount),
  reasoning: formatted(amount),
});

const attemptSchema = z.object({
  schemaVersion: z.literal(1),
  jobKey: formatted(jobKey),
  conversationId: formatted(attemptId),
  repository: formatted(attemptId),
  route: formatted(attemptId),
  profile: formatted(attemptId),
  tier: formatted(attemptId),
  workflowKind: formatted(attemptId),
  workflowStage: formatted(attemptId),
  terminalReason: formatted(attemptId.nullable()),
  infrastructureKind: formatted(attemptId.nullable()),
  requestedModel: formatted(attemptId.nullable()),
  actualModel: formatted(attemptId.nullable()),
  actualProvider: formatted(attemptId.nullable()),
  costCurrency: formatted(attemptId.nullable()),
  issue: formatted(count.nullable()),
  pullRequest: formatted(count.nullable()),
  round: formatted(count),
  retry: formatted(count),
  queuedAt: formatted(count.nullable()),
  startedAt: formatted(count),
  finishedAt: formatted(count.nullable()),
  reviewVerdict: z.enum(REVIEW_VERDICTS).nullable(),
  costAmount: formatted(amount.nullable()),
  tokens: tokens.nullable(),
});

// A finish time before the start is read from the input, not from the parsed object: zod runs object checks only when every field
// passes, and a finish-before-start error must be reported together with the field errors.
const startedAfterFinish = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null) return false;
  const { startedAt, finishedAt } = value as Record<string, unknown>;
  return (
    finishedAt !== null &&
    count.safeParse(startedAt).success &&
    count.safeParse(finishedAt).success &&
    (finishedAt as number) < (startedAt as number)
  );
};

const decodeAttemptFields = decodeWith(attemptSchema);

// Every issue of the record is reported together; the order of the issues carries no meaning.
export const decodeAttempt: Decoder<AttemptRecord> = (value) => {
  const decoded = decodeAttemptFields(value);
  if (!startedAfterFinish(value)) return decoded;
  const order: DecodeIssue = { code: 'unexpected_value', path: ['finishedAt'] };
  return { ok: false, issues: decoded.ok ? [order] : [...decoded.issues, order] };
};

export function sanitizeAttempt(value: unknown): AttemptRecord | null {
  const decoded = decodeAttempt(value);
  return decoded.ok ? decoded.value : null;
}
