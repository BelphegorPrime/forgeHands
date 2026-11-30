import { known, metrics } from '../metrics.ts';
import { UNAVAILABLE_CODES } from './run-states.ts';

// The three places where the environment, not the code, can fail a run or a check.
export const INFRA_KINDS = ['provider', 'clone', 'ci'] as const;
export type InfraKind = (typeof INFRA_KINDS)[number];

// Three retries over two hours: long enough for a provider or runner outage to end, short enough that a real defect still reaches a human.
export const INFRA_RETRY_DELAYS_MS = [10 * 60_000, 30 * 60_000, 80 * 60_000];
export const INFRA_RETRY_LIMIT = INFRA_RETRY_DELAYS_MS.length;

// Codes that say the model provider could not be reached, on top of the gateway codes of UNAVAILABLE_CODES.
const PROVIDER_CODES = new Set(['LLMServiceUnavailableError', 'LLMConnectionError', 'APIConnectionError', 'InternalServerError', 'ServiceUnavailableError']);

/** Delay before the next infrastructure retry, or null once the retries are used up. */
export function infraBackoff(retries: number): number | null {
  return Number.isInteger(retries) && retries >= 0 && retries < INFRA_RETRY_LIMIT ? INFRA_RETRY_DELAYS_MS[retries] : null;
}

// Rate limit and iteration limit are not listed on purpose: they keep their own handling.
export function classifyProviderError(code: string | undefined): boolean {
  return code !== undefined && (UNAVAILABLE_CODES.has(code) || PROVIDER_CODES.has(code));
}

export function countInfraFailure(kind: string): void {
  metrics.inc('forgehands_infra_failures_total', { kind: known(kind, INFRA_KINDS) });
}
