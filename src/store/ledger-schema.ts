import { z } from 'zod';
import {
  type BreakerState,
  CLONE_FAILURE_CLASSES,
  type CloneBreakerRecord,
  type ControlRecord,
  type ProviderBlockRecord,
  type ReleaseAuthorization,
} from '../types.ts';
import { type Decoder, decodeWith } from '../utils/decoder.ts';

// The persisted ledger file, described per version. Each entry of a collection is checked on its own when it loads, so one bad entry is
// dropped and logged by the store, and the rest still load. The checks are the ones the store has always made: an older ledger lacks some
// fields, and no field a version did not have is required here.

// A value that must be a finite number of zero or more (zod rejects NaN and Infinity).
const nonNegative = z.number().nonnegative();
// A safe integer above zero, the shape of a record id or a timestamp.
const positiveCount = z.int().positive();
// A string that is not only whitespace.
const nonBlank = z.string().refine((value) => value.trim() !== '');
// An instant written by toISOString(), so it round-trips byte for byte.
const isoInstant = z.string().refine((value) => {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
});

// The envelope every version shares. `jobs` must be a list; each job is checked by its own schema below.
const envelope = z.object({ jobs: z.array(z.unknown()) });

// A job row needs a non-empty id; all other fields are read by the job code and may be absent in older ledgers.
const persistedJob = z.object({ id: z.string().min(1) });

// Only the proof a release needs is kept; a missing or malformed one is dropped by the store, so it cannot authorize a release.
const releaseAuthorization = z.object({
  repository: nonBlank,
  issue: positiveCount,
  label: nonBlank,
  login: nonBlank,
  deliveryId: nonBlank,
});

const BREAKER_STATES: [BreakerState, ...BreakerState[]] = ['closed', 'open', 'half_open'];
const breakerTrial = z.object({
  owner: z.string(),
  conversation: z.string().nullable(),
  started: nonNegative,
  deadline: nonNegative,
});
const cloneFailure = z.object({
  class: z.enum(CLONE_FAILURE_CLASSES),
  repository: z.string(),
  at: nonNegative,
  conversation: z.string(),
});
const cloneBreaker = z.object({
  state: z.enum(BREAKER_STATES),
  incident: nonNegative,
  opened_at: nonNegative.nullable(),
  retry_at: nonNegative.nullable(),
  notified: z.boolean(),
  trial: breakerTrial.nullable(),
  failures: z.array(cloneFailure),
});

const controlRecord = z.object({
  scope: z.string(),
  action: z.enum(['drain', 'pause', 'resume']),
  since: isoInstant,
  actor: z.string(),
  reason: z.string(),
});

// The provider block is the record of a label the provider's job was blocked by; a pull request block names its head commit, an issue has none.
const providerBlock = z
  .object({
    repository: z.string(),
    number: positiveCount,
    subject: z.enum(['issue', 'pull']),
    job: z.string(),
    tier: z.string(),
    route: z.string(),
    head: z
      .string()
      .regex(/^[a-f0-9]{40,64}$/)
      .nullable(),
    label: z.string(),
    actor: z.string(),
    addId: positiveCount,
    addedAt: positiveCount,
    releases: nonNegative.optional(),
  })
  .refine((block) => (block.subject === 'pull') === (block.head !== null));

// Every version of the file, from version 2 (the oldest one loadable) to LEDGER_VERSION. The migrations since then only added optional
// fields or defaults (waiting_for_local, audit, deployment evidence), and no checked field changed type, so each version checks the
// same shape. When a format bump changes a checked field, give the new version its own schema here and keep the old entries as they
// are, since older files are still read through them. A test fails if a version up to LEDGER_VERSION has no entry.
export const LEDGER_SCHEMAS = {
  2: envelope,
  3: envelope,
  4: envelope,
  5: envelope,
  6: envelope,
  7: envelope,
  8: envelope,
} as const;

// Validates with the schema and returns the value as it was read, unknown fields included, as the store has always kept it.
function keepAsRead<T>(schema: z.ZodType): Decoder<T> {
  const check = decodeWith(schema);
  return (input) => {
    const result = check(input);
    return result.ok ? { ok: true, value: input as T } : result;
  };
}

// The file of one version. Only the envelope is checked here; a job is checked by decodePersistedJob, so one bad job does not refuse the file.
export function ledgerDecoder(
  version: keyof typeof LEDGER_SCHEMAS,
): Decoder<{ jobs: unknown[] } & Record<string, unknown>> {
  return keepAsRead(LEDGER_SCHEMAS[version]);
}

export type PersistedJobRow = Record<string, unknown> & { id: string };
export const decodePersistedJob: Decoder<PersistedJobRow> = keepAsRead(persistedJob);

// This validates persisted evidence shape only; it cannot establish release authorization.
export const decodeReleaseAuthorization: Decoder<ReleaseAuthorization> = decodeWith(releaseAuthorization);

// A ledger without the breaker is a closed breaker; a broken one is left out so that the run starts closed instead of acting on junk.
export const decodeCloneBreaker: Decoder<CloneBreakerRecord> = keepAsRead(cloneBreaker);

export const decodeControlRecord: Decoder<ControlRecord> = keepAsRead(controlRecord);

// A provider block or release that does not parse is dropped on load: the job it names then stays blocked for a human, which is the safe default.
export function isProviderBlock(value: unknown): value is ProviderBlockRecord {
  return providerBlock.safeParse(value).success;
}
