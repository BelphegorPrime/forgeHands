import type { Forge } from '../types/forge.ts';
import type { RiskDiff } from './risk-rules.ts';

// The caller always gets a diff back: a provider that cannot prove completeness (or whose read throws) is an unknown, not a failure.
export async function readRiskDiff(forge: Forge, repository: string, number: number, head: string): Promise<RiskDiff> {
  if (typeof forge.riskDiff !== 'function') return { status: 'unknown', reason: 'provider has no riskDiff' };
  try {
    return await forge.riskDiff(repository, number, head);
  } catch {
    // The reason must not carry an error message: it may carry a URL or other forge- or repository-specific text.
    return { status: 'unknown', reason: 'read failed' };
  }
}
