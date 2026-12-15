import type { RunRole, RunTokens } from './types.ts';

const counts = new Intl.NumberFormat('en-US');

// A count that no run reported shows as a dash; an explicit zero is a real number and shows as one.
export function formatTokenCount(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? counts.format(value) : '—';
}

// The tokens spent on a run: prompt, completion and reasoning. A counter nobody reported stays null, and so does the total when none did.
export interface SpentTokens {
  prompt: number | null;
  completion: number | null;
  reasoning: number | null;
  total: number | null;
}

const spentFields = ['prompt', 'completion', 'reasoning'] as const;

export function spentOf(tokens: Partial<RunTokens> | null | undefined): SpentTokens | null {
  return sumSpent([tokens ? spentFieldsOf(tokens) : null]);
}

function spentFieldsOf(tokens: Partial<RunTokens>): SpentTokens {
  const value = (field: (typeof spentFields)[number]) => {
    const count = tokens[field];
    return typeof count === 'number' && Number.isFinite(count) ? count : null;
  };
  const prompt = value('prompt');
  const completion = value('completion');
  const reasoning = value('reasoning');
  const reported = [prompt, completion, reasoning].filter((count): count is number => count !== null);
  return { prompt, completion, reasoning, total: reported.length ? reported.reduce((a, b) => a + b, 0) : null };
}

// Adds several rows' reported counters; a row without tokens adds nothing, and a counter no row reported stays null.
export function sumSpent(rows: (SpentTokens | null | undefined)[]): SpentTokens | null {
  const sums: Record<(typeof spentFields)[number], number | null> = { prompt: null, completion: null, reasoning: null };
  for (const row of rows) {
    if (!row) continue;
    for (const field of spentFields) {
      const count = row[field];
      if (typeof count === 'number') sums[field] = (sums[field] ?? 0) + count;
    }
  }
  const reported = spentFields.map((field) => sums[field]).filter((count): count is number => count !== null);
  if (!reported.length) return null;
  return { ...sums, total: reported.reduce((a, b) => a + b, 0) };
}

const counterLabels: [keyof RunTokens, string][] = [
  ['prompt', 'Prompt'],
  ['completion', 'Completion'],
  ['cache_read', 'Cache read'],
  ['cache_write', 'Cache write'],
  ['reasoning', 'Reasoning'],
];

// Every counter in a fixed order, then the total spent (prompt, completion, reasoning), so two tickets line up; a counter that was not reported is a dash, not a zero.
export function tokenRows(tokens: RunTokens | null | undefined): { label: string; value: string }[] {
  const rows = counterLabels.map(([key, label]) => ({ label, value: formatTokenCount(tokens?.[key]) }));
  return [...rows, { label: 'Total', value: formatTokenCount(spentOf(tokens)?.total ?? null) }];
}

const roleNames: Record<RunRole, string> = {
  planner: 'Planner',
  worker: 'Worker',
  reviewer: 'Reviewer',
  security_review: 'Security review',
};

export function roleLabel(role: RunRole): string {
  return roleNames[role];
}

export interface TokenRow {
  issue: string;
  issue_url: string | null;
  title: string;
  tokens: number;
}

// The open tickets ranked by spent tokens as the snapshot sends them; an older response has no such field, and a malformed row is dropped.
export function tokenRanking(value: unknown): TokenRow[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (row): row is TokenRow =>
      typeof row?.issue === 'string' &&
      typeof row?.title === 'string' &&
      (row?.issue_url === null || typeof row?.issue_url === 'string') &&
      typeof row?.tokens === 'number' &&
      Number.isFinite(row.tokens),
  );
}

export interface ModelTokenRow {
  model: string;
  attempts: string;
  prompt: string;
  completion: string;
  reasoning: string;
  total: string;
}

// The attempts of each requested model with the tokens they spent, as the snapshot sends them; a model no attempt reported tokens for shows dashes, and a malformed group is dropped.
export function modelTokenRows(value: unknown): ModelTokenRow[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((group) => typeof group?.value === 'string' && typeof group?.samples === 'number')
    .map((group) => {
      const spent = (group.spent ?? null) as SpentTokens | null;
      return {
        model: group.value,
        attempts: formatTokenCount(group.samples),
        prompt: formatTokenCount(spent?.prompt ?? null),
        completion: formatTokenCount(spent?.completion ?? null),
        reasoning: formatTokenCount(spent?.reasoning ?? null),
        total: formatTokenCount(spent?.total ?? null),
      };
    });
}
