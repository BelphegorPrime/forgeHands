import type { AttemptRecord, TokenTotals } from '../types.ts';
import { ATTEMPT_ID_MAX, REVIEW_VERDICTS } from '../types.ts';
import { type Decoder, decodeIssue } from '../utils/decoder.ts';

const tokenKeys = ['prompt', 'completion', 'cache_read', 'cache_write', 'reasoning'] as const;
const requiredStrings = [
  'conversationId',
  'repository',
  'route',
  'profile',
  'tier',
  'workflowKind',
  'workflowStage',
] as const;
const nullableStrings = [
  'terminalReason',
  'infrastructureKind',
  'requestedModel',
  'actualModel',
  'actualProvider',
  'costCurrency',
] as const;
const validString = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= ATTEMPT_ID_MAX &&
  /^[A-Za-z0-9._:/#@+ -]+$/.test(value);
// RevertKeeper uses repository!pr<number>:<route>:<sha8>. Keep the exception local to jobKey.
const validJobKey = (value: unknown): value is string =>
  validString(value) ||
  (typeof value === 'string' &&
    validString(value.replace('!', '#')) &&
    /^[^!]+!pr[1-9]\d*:.+:[0-9a-f]{8}$/i.test(value));
const validNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;
const validInteger = (value: unknown): value is number => validNumber(value) && Number.isSafeInteger(value);
const validNullableInteger = (value: unknown): value is number | null => value === null || validInteger(value);
const validNullableString = (value: unknown): value is string | null => value === null || validString(value);

export const decodeAttempt: Decoder<AttemptRecord> = (value) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return decodeIssue('invalid_type');
  const input = value as Record<string, unknown>;
  if (input.schemaVersion !== 1) return decodeIssue('unexpected_value', ['schemaVersion']);
  if (!validJobKey(input.jobKey)) return decodeIssue('invalid_format', ['jobKey']);
  for (const key of requiredStrings) {
    if (!validString(input[key])) return decodeIssue('invalid_format', [key]);
  }
  for (const key of nullableStrings) {
    if (!validNullableString(input[key])) return decodeIssue('invalid_format', [key]);
  }
  if (!validNullableInteger(input.issue)) return decodeIssue('invalid_format', ['issue']);
  if (!validNullableInteger(input.pullRequest)) return decodeIssue('invalid_format', ['pullRequest']);
  if (!validInteger(input.round)) return decodeIssue('invalid_format', ['round']);
  if (!validInteger(input.retry)) return decodeIssue('invalid_format', ['retry']);
  if (!validNullableInteger(input.queuedAt)) return decodeIssue('invalid_format', ['queuedAt']);
  if (!validInteger(input.startedAt)) return decodeIssue('invalid_format', ['startedAt']);
  if (!validNullableInteger(input.finishedAt)) return decodeIssue('invalid_format', ['finishedAt']);
  if (input.finishedAt !== null && input.finishedAt < input.startedAt)
    return decodeIssue('unexpected_value', ['finishedAt']);
  if (
    !(
      input.reviewVerdict === null ||
      (typeof input.reviewVerdict === 'string' && (REVIEW_VERDICTS as readonly string[]).includes(input.reviewVerdict))
    )
  )
    return decodeIssue('unexpected_value', ['reviewVerdict']);
  if (input.costAmount !== null && !validNumber(input.costAmount)) return decodeIssue('invalid_format', ['costAmount']);
  let tokens: TokenTotals | null = null;
  if (input.tokens !== null) {
    if (typeof input.tokens !== 'object' || input.tokens === null || Array.isArray(input.tokens))
      return decodeIssue('invalid_type', ['tokens']);
    const source = input.tokens as Record<string, unknown>;
    for (const key of tokenKeys) {
      if (!validNumber(source[key])) return decodeIssue('invalid_format', ['tokens', key]);
    }
    tokens = {
      prompt: source.prompt as number,
      completion: source.completion as number,
      cache_read: source.cache_read as number,
      cache_write: source.cache_write as number,
      reasoning: source.reasoning as number,
    };
  }
  return {
    ok: true,
    value: {
      schemaVersion: 1,
      jobKey: input.jobKey,
      conversationId: input.conversationId as string,
      repository: input.repository as string,
      issue: input.issue,
      pullRequest: input.pullRequest,
      route: input.route as string,
      profile: input.profile as string,
      tier: input.tier as string,
      workflowKind: input.workflowKind as string,
      workflowStage: input.workflowStage as string,
      round: input.round,
      retry: input.retry,
      queuedAt: input.queuedAt as number | null,
      startedAt: input.startedAt as number,
      finishedAt: input.finishedAt as number | null,
      terminalReason: input.terminalReason as string | null,
      infrastructureKind: input.infrastructureKind as string | null,
      requestedModel: input.requestedModel as string | null,
      actualModel: input.actualModel as string | null,
      actualProvider: input.actualProvider as string | null,
      tokens,
      costAmount: input.costAmount as number | null,
      costCurrency: input.costCurrency as string | null,
      reviewVerdict: input.reviewVerdict as AttemptRecord['reviewVerdict'],
    },
  };
};

export function sanitizeAttempt(value: unknown): AttemptRecord | null {
  const decoded = decodeAttempt(value);
  return decoded.ok ? decoded.value : null;
}
