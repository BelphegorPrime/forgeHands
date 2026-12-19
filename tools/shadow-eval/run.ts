// The shadow evaluation runner (#1308, part of #1167). It loads the frozen corpus, applies the existing pre-flight rules as the baseline and
// prints redacted counts only: ids and verdicts, never ticket text, expected labels or rationales. It makes no provider call and no forge write.
// The live mode refuses to run: the #1166 shadow intake is not on master and no approved Decision endpoint exists (docs/decisions.md, #1306).
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { splitViolations, ticketViolations } from '../../src/agent/preflight.ts';

export type Expected = 'direct' | 'epic' | 'ambiguous';

export interface ShadowCase {
  id: string;
  title: string;
  body: string;
  expected: Expected;
  rationale: string;
}

export const CASE_LIMIT = 18;
// The pre-flight's pinned blocking rules (TICKET_PREFLIGHT_BLOCK default), so the baseline matches production.
export const PINNED_BLOCK: readonly number[] = [2, 3];
const KEYS = ['body', 'expected', 'id', 'rationale', 'title'];
const EXPECTED: readonly Expected[] = ['direct', 'epic', 'ambiguous'];

/** Loads and checks the corpus: an array of at most CASE_LIMIT cases with exactly the documented keys and text fields. */
export function loadCases(raw: string): ShadowCase[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error('cases.json must be an array');
  if (parsed.length > CASE_LIMIT)
    throw new Error(`cases.json holds ${parsed.length} cases; the bound is ${CASE_LIMIT}`);
  return parsed.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null) throw new Error(`case ${index} is not an object`);
    const keys = Object.keys(entry).sort();
    if (keys.join(',') !== KEYS.join(',')) throw new Error(`case ${index} has unexpected keys`);
    const record = entry as Record<string, unknown>;
    for (const field of ['id', 'title', 'body', 'rationale'])
      if (typeof record[field] !== 'string' || !(record[field] as string).trim())
        throw new Error(`case ${index}: ${field} must be a nonempty string`);
    if (!EXPECTED.includes(record.expected as Expected)) throw new Error(`case ${index}: unexpected verdict`);
    return record as unknown as ShadowCase;
  });
}

export interface Verdict {
  id: string;
  expected: Expected;
  /** The rule numbers that block without splitting, from the pinned pre-flight. */
  blockingRules: number[];
}

/** The pre-flight baseline: a case the rules block counts as "not a direct ticket". The rules never predict "epic" on their own. */
export async function baselineVerdicts(cases: readonly ShadowCase[]): Promise<Verdict[]> {
  const verdicts: Verdict[] = [];
  for (const entry of cases) {
    const { blocking } = splitViolations(await ticketViolations(entry.body), [...PINNED_BLOCK]);
    verdicts.push({ id: entry.id, expected: entry.expected, blockingRules: blocking.map((v) => v.rule) });
  }
  return verdicts;
}

export interface Ratio {
  count: number;
  denominator: number;
  /** Null when the denominator is zero: the rate is unknown, not zero. */
  rate: number | null;
}

const ratio = (count: number, denominator: number): Ratio => ({
  count,
  denominator,
  rate: denominator === 0 ? null : count / denominator,
});

export interface Summary {
  direct: { falseSplits: Ratio };
  epic: { missed: Ratio };
  ambiguous: { blocked: Ratio };
  attempts: number;
  /** The rules make no provider call, so abstentions, outages, latency and cost are not applicable. */
  providerCalls: 0;
}

/** Counts a direct case the rules block as a false split, and an epic the rules do not block as a missed epic. */
export function summarize(verdicts: readonly Verdict[]): Summary {
  const count = (expected: Expected) => verdicts.filter((v) => v.expected === expected);
  const directCases = count('direct');
  const epicCases = count('epic');
  const ambiguousCases = count('ambiguous');
  return {
    direct: { falseSplits: ratio(directCases.filter((v) => v.blockingRules.length > 0).length, directCases.length) },
    epic: { missed: ratio(epicCases.filter((v) => v.blockingRules.length === 0).length, epicCases.length) },
    ambiguous: {
      blocked: ratio(ambiguousCases.filter((v) => v.blockingRules.length > 0).length, ambiguousCases.length),
    },
    attempts: verdicts.length,
    providerCalls: 0,
  };
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes('--live')) {
    process.stderr.write(
      'live run unavailable: the #1166 shadow intake is not on master and no approved Decision endpoint exists (docs/decisions.md, #1306)\n',
    );
    return 2;
  }
  const cases = loadCases(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));
  const verdicts = await baselineVerdicts(cases);
  process.stdout.write(
    JSON.stringify(
      { verdicts: verdicts.map(({ id, blockingRules }) => ({ id, blockingRules })), summary: summarize(verdicts) },
      null,
      2,
    ) + '\n',
  );
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
