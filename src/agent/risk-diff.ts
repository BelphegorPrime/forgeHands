import type { Forge } from '../types/forge.ts';
import type { RiskDiff } from './risk-rules.ts';

const SHA_RE = /^[0-9a-f]{40}$/i;
const KINDS: readonly string[] = ['added', 'modified', 'deleted', 'renamed'];

// A `complete` result from a provider is only trusted when it echoes the requested head and every field it records has the shape the risk rules rely on; anything else would let a malformed diff pose as a proven one.
function wellFormedComplete(diff: unknown, head: string): boolean {
  if (diff === null || typeof diff !== 'object') return false;
  const d = diff as Record<string, unknown>;
  if (d.head !== head) return false;
  if (typeof d.head !== 'string' || !SHA_RE.test(d.head)) return false;
  if (typeof d.mergeBase !== 'string' || !SHA_RE.test(d.mergeBase)) return false;
  if (!Array.isArray(d.changes)) return false;
  return d.changes.every((entry) => {
    if (entry === null || typeof entry !== 'object') return false;
    const c = entry as Record<string, unknown>;
    if (typeof c.path !== 'string' || !c.path) return false;
    if (typeof c.kind !== 'string' || !KINDS.includes(c.kind)) return false;
    if (c.kind === 'renamed') return typeof c.previousPath === 'string' && c.previousPath.length > 0;
    return c.previousPath === undefined;
  });
}

// The caller always gets a diff back: a provider that cannot prove completeness (or whose read throws) is an unknown, not a failure.
// `onReadFailure` reports a thrown read or a sanitized transport marker separately, so an advisory log can name the failure without treating it as evidence.
export async function readRiskDiff(
  forge: Forge,
  repository: string,
  number: number,
  head: string,
  onReadFailure?: () => void,
): Promise<RiskDiff> {
  if (typeof forge.riskDiff !== 'function') return { status: 'unknown', reason: 'provider has no riskDiff' };
  try {
    const result = await forge.riskDiff(repository, number, head);
    const r = result as { status?: unknown; reason?: unknown } | null;
    // Only a well-formed complete diff or an unknown with a string reason is trusted; every other shape is malformed.
    if (r !== null && typeof r === 'object' && r.status === 'complete') {
      return wellFormedComplete(result, head) ? result : { status: 'unknown', reason: 'malformed diff' };
    }
    if (result?.status === 'unknown' && result.readFailure === 'transport') {
      onReadFailure?.();
      return { status: 'unknown', reason: 'unverified Forgejo diff' };
    }
    if (r !== null && typeof r === 'object' && r.status === 'unknown' && typeof r.reason === 'string') {
      return result;
    }
    return { status: 'unknown', reason: 'malformed diff' };
  } catch {
    onReadFailure?.();
    // The reason must not carry an error message: it may carry a URL or other forge- or repository-specific text.
    return { status: 'unknown', reason: 'read failed' };
  }
}
