// The nearest-rank percentile of an ascending list: the sample at rank ceil(p * n), or null for an empty list.
export const percentile = (sorted: number[], p: number): number | null =>
  sorted.length ? (sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] as number) : null;
