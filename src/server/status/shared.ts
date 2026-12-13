export const DAY_MS = 24 * 3600 * 1000;

export const iso = (value: number | null): string | null => (value === null ? null : new Date(value).toISOString());

export const finiteOrZero = (value: number | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;
