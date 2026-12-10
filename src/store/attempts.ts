import { ATTEMPT_ID_MAX, REVIEW_VERDICTS } from '../types.ts';
import type { AttemptRecord, TokenTotals } from '../types.ts';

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

export function sanitizeAttempt(value: unknown): AttemptRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (
    input.schemaVersion !== 1 ||
    !validJobKey(input.jobKey) ||
    !requiredStrings.every((key) => validString(input[key])) ||
    !nullableStrings.every((key) => validNullableString(input[key]))
  )
    return null;
  if (
    !validNullableInteger(input.issue) ||
    !validNullableInteger(input.pullRequest) ||
    !validInteger(input.round) ||
    !validInteger(input.retry) ||
    !validNullableInteger(input.queuedAt) ||
    !validInteger(input.startedAt) ||
    !validNullableInteger(input.finishedAt)
  )
    return null;
  if (input.finishedAt !== null && input.finishedAt < input.startedAt) return null;
  if (
    !(
      input.reviewVerdict === null ||
      (typeof input.reviewVerdict === 'string' && (REVIEW_VERDICTS as readonly string[]).includes(input.reviewVerdict))
    )
  )
    return null;
  if (input.costAmount !== null && !validNumber(input.costAmount)) return null;
  let tokens: TokenTotals | null = null;
  if (input.tokens !== null) {
    if (typeof input.tokens !== 'object' || input.tokens === null || Array.isArray(input.tokens)) return null;
    const source = input.tokens as Record<string, unknown>;
    if (!tokenKeys.every((key) => validNumber(source[key]))) return null;
    tokens = {
      prompt: source.prompt as number,
      completion: source.completion as number,
      cache_read: source.cache_read as number,
      cache_write: source.cache_write as number,
      reasoning: source.reasoning as number,
    };
  }
  return {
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
  };
}
