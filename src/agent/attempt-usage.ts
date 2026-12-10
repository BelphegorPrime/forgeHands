import type { AttemptRecord, Json } from '../types.ts';
import { conversationCost, TOKEN_FIELDS, tokenUsage } from './run-states.ts';

export type AttemptUsage = Pick<
  AttemptRecord,
  'requestedModel' | 'actualModel' | 'actualProvider' | 'tokens' | 'costAmount' | 'costCurrency'
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function usageMap(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]) => {
      if (!isRecord(entry)) return [];
      return [
        [
          key,
          {
            accumulated_token_usage: isRecord(entry.accumulated_token_usage)
              ? entry.accumulated_token_usage
              : undefined,
            token_usages: Array.isArray(entry.token_usages) ? entry.token_usages.filter(isRecord) : undefined,
            accumulated_cost: entry.accumulated_cost,
          },
        ],
      ];
    }),
  );
}

export function parseAttemptUsage(data: Json): AttemptUsage {
  const conversation = isRecord(data) ? data : {};
  const stats = isRecord(conversation.stats) ? conversation.stats.usage_to_metrics : undefined;
  const metrics = isRecord(conversation.metrics) ? conversation.metrics.usage_to_metrics : undefined;
  const usage = {
    stats: { usage_to_metrics: stats == null ? undefined : usageMap(stats) },
    metrics: { usage_to_metrics: usageMap(metrics) },
  };
  const tokens = tokenUsage(usage);
  const costAmount = conversationCost(usage);
  const agent = conversation.agent;
  const model = isRecord(agent) && isRecord(agent.llm) ? agent.llm.model : null;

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
