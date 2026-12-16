import { z } from 'zod';
import { controlReason, MAX_CONTROL_MINUTES } from '../agent/control-limits.ts';
import { DECISION_OPTIONS } from '../agent/decision-workflow.ts';
import { decodeWith, type Decoder } from '../utils/decoder.ts';

// The JSON bodies of the control API, as zod schemas. A body that fails its schema is answered as before (a fixed 400 code);
// the schema says only whether the shape is right, and the rules that need the configuration stay with the handler.

// A reason is one line of at most 500 characters, with no control or separator characters, and never the control token.
// controlReason holds that rule, so the schema and the handler agree. The decoded reason is trimmed.
const reasonOf = (controlToken: string | null | undefined) =>
  z
    .string()
    .refine((reason) => controlReason(reason, controlToken) !== null, 'invalid_reason')
    .transform((reason) => reason.trim());

// The body of drain, pause and resume: a reason and at most one scope (a repository or a route). The scope is checked against
// the configured repositories and routes by the handler.
export const controlActionBody = (controlToken: string | null | undefined) =>
  z
    .strictObject({
      reason: reasonOf(controlToken),
      repository: z.string().optional(),
      route: z.string().optional(),
    })
    .refine((body) => body.repository === undefined || body.route === undefined, 'one_scope');

export const decodeControlAction = (
  controlToken: string | null | undefined,
): Decoder<z.infer<ReturnType<typeof controlActionBody>>> => decodeWith(controlActionBody(controlToken));

// The body of POST and DELETE /api/control/limits. The overrides are read by readLimitOverrides, which names the allowed range
// in its messages; the schema checks the reason and the minutes and lets the overrides through.
export const limitsBody = (controlToken: string | null | undefined) =>
  z.strictObject({
    reason: reasonOf(controlToken),
    expires_in_minutes: z.number().int().min(1).max(MAX_CONTROL_MINUTES),
    max_concurrent: z.unknown().optional(),
    max_concurrent_per_tier: z.unknown().optional(),
    max_runs_per_hour: z.unknown().optional(),
  });

export const decodeLimits = (
  controlToken: string | null | undefined,
): Decoder<z.infer<ReturnType<typeof limitsBody>>> => decodeWith(limitsBody(controlToken));

// The body of POST /api/decisions/resolve: exactly these four fields. The reason's length, its line rule and its secret check
// stay in decodeResolveBody, which answers them with their own codes.
export const resolveBody = z.strictObject({
  id: z.string().min(1).max(200),
  expectedVersion: z.number().int().min(1),
  option: z.enum(DECISION_OPTIONS),
  reason: z.string(),
});
