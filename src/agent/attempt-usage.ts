import type { AttemptRecord, Json } from '../types.ts';
import { type Decoder, decodeRecord } from '../utils/decoder.ts';
import { TOKEN_FIELDS } from '../utils/usage.ts';
import { conversationCost, tokenUsage } from './run-states.ts';

export type AttemptUsage = Pick<
  AttemptRecord,
  'requestedModel' | 'actualModel' | 'actualProvider' | 'tokens' | 'costAmount' | 'costCurrency'
>;

function object(input: unknown): Record<string, unknown> | undefined {
  const decoded = decodeRecord(input);
  return decoded.ok ? decoded.value : undefined;
}

const decodeUsageEntry: Decoder<{
  accumulated_token_usage: Record<string, unknown> | undefined;
  token_usages: Record<string, unknown>[] | undefined;
  accumulated_cost: unknown;
}> = (input) => {
  const record = decodeRecord(input);
  if (!record.ok) return record;
  const entry = record.value;
  return {
    ok: true,
    value: {
      accumulated_token_usage: object(entry.accumulated_token_usage),
      token_usages: Array.isArray(entry.token_usages)
        ? entry.token_usages.map(object).filter((value) => value !== undefined)
        : undefined,
      accumulated_cost: entry.accumulated_cost,
    },
  };
};

function usageMap(value: unknown): Record<string, unknown> {
  const source = object(value);
  if (!source) return {};
  return Object.fromEntries(
    Object.entries(source).flatMap(([key, entry]) => {
      const decoded = decodeUsageEntry(entry);
      return decoded.ok ? [[key, decoded.value]] : [];
    }),
  );
}

export function parseAttemptUsage(data: Json): AttemptUsage {
  const conversation = object(data);
  const stats = object(conversation?.stats)?.usage_to_metrics;
  const metrics = object(conversation?.metrics)?.usage_to_metrics;
  const usage = {
    stats: { usage_to_metrics: stats == null ? undefined : usageMap(stats) },
    metrics: { usage_to_metrics: usageMap(metrics) },
  };
  const tokens = tokenUsage(usage);
  const costAmount = conversationCost(usage);
  const model = object(object(conversation?.agent)?.llm)?.model;

  return {
    requestedModel: typeof model === 'string' && model.trim() ? model : null,
    actualModel: null,
    actualProvider: null,
    // Missing counters are not observed zeroes and would understate usage.
    tokens: tokens && TOKEN_FIELDS.every((field) => Number.isFinite(tokens[field])) ? tokens : null,
    costAmount: Number.isFinite(costAmount) ? costAmount : null,
    costCurrency: null,
  };
}
