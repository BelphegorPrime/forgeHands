import type { RunRole, RunTokens } from './types.ts';

const counts = new Intl.NumberFormat('en-US');
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

// A count that no run reported shows as a dash; an explicit zero is a real number and shows as one.
export function formatTokenCount(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? counts.format(value) : '—';
}

// A cost under a cent keeps two significant digits, so a small positive cost never reads as $0.00.
export function formatRunCost(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (value > 0 && value < 0.01) return '$' + value.toPrecision(2);
  return dollars.format(value);
}

const counterLabels: [keyof RunTokens, string][] = [
  ['prompt', 'Prompt'],
  ['completion', 'Completion'],
  ['cache_read', 'Cache read'],
  ['cache_write', 'Cache write'],
  ['reasoning', 'Reasoning'],
];

// Every counter in a fixed order, so two tickets line up; a counter that was not reported is a dash, not a zero.
export function tokenRows(tokens: RunTokens | null | undefined): { label: string; value: string }[] {
  return counterLabels.map(([key, label]) => ({ label, value: formatTokenCount(tokens?.[key]) }));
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

export interface ExpensiveRow {
  issue: string;
  issue_url: string | null;
  title: string;
  cost: number;
}

// The ranking of the open tickets as the snapshot sends it; an older response has no such field, and a malformed row is dropped.
export function expensiveRanking(value: unknown): ExpensiveRow[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (row): row is ExpensiveRow =>
      typeof row?.issue === 'string' &&
      typeof row?.title === 'string' &&
      (row?.issue_url === null || typeof row?.issue_url === 'string') &&
      typeof row?.cost === 'number' &&
      Number.isFinite(row.cost),
  );
}
