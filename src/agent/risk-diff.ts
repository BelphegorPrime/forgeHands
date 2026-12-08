// A thin wrapper around forge.riskDiff: turns a missing capability, a thrown error or malformed data into an unknown diff,
// so callers never have to inspect forge output before trusting it. The forge's text is untrusted input.
import type { Forge } from '../types/forge.ts';
import type { RiskDiff } from './risk-rules.ts';

export async function readRiskDiff(forge: Forge, repository: string, number: number, head: string): Promise<RiskDiff> {
  if (forge.riskDiff === undefined) return { status: 'unknown', reason: 'provider has no riskDiff' };
  let result: unknown;
  try {
    result = await forge.riskDiff(repository, number, head);
  } catch {
    return { status: 'unknown', reason: 'read failed' };
  }
  return wellFormed(result, head) ? (result as RiskDiff) : { status: 'unknown', reason: 'malformed diff' };
}

function wellFormed(result: unknown, head: string): result is RiskDiff {
  if (result === null || typeof result !== 'object') return false;
  const diff = result as Record<string, unknown>;
  if (diff.status === 'complete') {
    if (diff.head !== head || typeof diff.head !== 'string' || !/^[0-9a-f]{40}$/.test(diff.head)) return false;
    if (typeof diff.mergeBase !== 'string' || !/^[0-9a-f]{40}$/.test(diff.mergeBase)) return false;
    if (!Array.isArray(diff.changes)) return false;
    return diff.changes.every(changeWellFormed);
  }
  if (diff.status === 'unknown') return typeof diff.reason === 'string';
  return false;
}

function changeWellFormed(c: unknown): c is { path: string; previousPath?: string; kind: string } {
  if (c === null || typeof c !== 'object') return false;
  const ch = c as Record<string, unknown>;
  if (typeof ch.path !== 'string' || !ch.path) return false;
  if (!['added', 'modified', 'deleted', 'renamed'].includes(ch.kind as string)) return false;
  if (ch.kind === 'renamed') {
    if (typeof ch.previousPath !== 'string' || !ch.previousPath) return false;
  } else if (ch.previousPath !== undefined) {
    return false;
  }
  return true;
}
