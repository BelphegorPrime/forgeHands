import type { TokenTotals } from '../types.ts';

// The token counters a run reports, in the order the ledger and the status keep them.
export const TOKEN_FIELDS = ['prompt', 'completion', 'cache_read', 'cache_write', 'reasoning'] as const;

// A counter that is missing or not a finite number counts as zero in a sum.
export const finiteOrZero = (value: number | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;

// Adds the given fields of `tokens` onto `total`, in place. The fields default to all of them; a caller with a narrower published shape passes its own.
export function addTokens<K extends keyof TokenTotals>(
  total: Record<K, number>,
  tokens: Partial<TokenTotals>,
  fields: readonly K[] = TOKEN_FIELDS as unknown as readonly K[],
): void {
  for (const field of fields) total[field] += finiteOrZero(tokens[field]);
}

// The sum of the token counters of several runs, all five fields, with a missing or malformed counter as zero.
export function sumTokens(runs: Iterable<Partial<TokenTotals>>): Required<TokenTotals> {
  const total = { prompt: 0, completion: 0, cache_read: 0, cache_write: 0, reasoning: 0 };
  for (const tokens of runs) addTokens(total, tokens);
  return total;
}

// Cost in USD as the status shows it: three decimals.
export const roundCost = (cost: number): number => Math.round(cost * 1000) / 1000;
