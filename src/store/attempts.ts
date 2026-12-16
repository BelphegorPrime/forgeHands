import { z } from 'zod';
import type { AttemptRecord } from '../types.ts';
import { ATTEMPT_ID_MAX, REVIEW_VERDICTS } from '../types.ts';
import { type Decoder, type DecodeResult, decodeWith } from '../utils/decoder.ts';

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

const attemptSchema = z
  .object({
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
  })
  // Runs only when every field is valid, so a finish time before the start is reported after the field issues.
  .superRefine((value, ctx) => {
    if (value.finishedAt !== null && value.finishedAt < value.startedAt)
      ctx.addIssue({
        code: 'custom',
        path: ['finishedAt'],
        message: 'unexpected_value',
        params: { decode: 'unexpected_value' },
      });
  });

// The hand-written decoder stopped at its first issue; the caller sees the same single issue.
function firstIssue<T>(decode: Decoder<T>): Decoder<T> {
  return (input): DecodeResult<T> => {
    const result = decode(input);
    return result.ok ? result : { ok: false, issues: result.issues.slice(0, 1) };
  };
}

export const decodeAttempt: Decoder<AttemptRecord> = firstIssue(decodeWith(attemptSchema));

export function sanitizeAttempt(value: unknown): AttemptRecord | null {
  const decoded = decodeAttempt(value);
  return decoded.ok ? decoded.value : null;
}
