// The one canonical risk-review evidence line: it carries the exact head, merge base and policy revision a risk
// assessment ran for. Parsing is deliberately strict so callers can reject an ambiguous or hand-edited line.

export type RiskTuple = { head: string; mergeBase: string | null; policyRevision: string };

const SHA = '[0-9a-f]{40}|[0-9a-f]{64}';
const LINE = new RegExp(
  '^ForgeHands-Risk-Review: head=(' + SHA + ') merge_base=(none|' + SHA + ') policy_revision=([0-9a-f]{1,64})$',
);

export function riskEvidenceLine(t: RiskTuple): string {
  return `ForgeHands-Risk-Review: head=${t.head} merge_base=${t.mergeBase ?? 'none'} policy_revision=${t.policyRevision}`;
}

// Splitting every physical line and anchoring the pattern to it drops prose around the line and any trailing
// text on it; an array is returned so a caller can refuse more than one distinct tuple.
export function parseRiskEvidenceLines(text: string): RiskTuple[] {
  const tuples: RiskTuple[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const match = LINE.exec(line);
    if (!match) continue;
    tuples.push({
      head: match[1],
      mergeBase: match[2] === 'none' ? null : match[2],
      policyRevision: match[3],
    });
  }
  return tuples;
}
