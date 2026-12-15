import type { CandidateE2eRecord, E2eRecord } from '../types.ts';
import { candidateE2eMax } from '../store/job-store.ts';

// A run is green only when the suite ran, every scenario held without being inconclusive, and every cleanup held. Anything else is red.
export function runIsGreen(record: E2eRecord): boolean {
  return (
    record.error === null &&
    record.results.length > 0 &&
    record.results.every((result) => result.ok && !result.inconclusive && result.cleanup === 'ok')
  );
}

// Keeps the last run of each candidate version, newest last, and drops the oldest rows beyond the cap.
export function recordCandidate(rows: CandidateE2eRecord[], row: CandidateE2eRecord): CandidateE2eRecord[] {
  return [...rows.filter((existing) => existing.version !== row.version), row].slice(-candidateE2eMax);
}

// The result of the last run of a candidate: true green, false red, undefined when no run of it is in the ledger.
export function candidateGreenOf(
  rows: readonly CandidateE2eRecord[] | undefined,
  version: string,
): boolean | undefined {
  return rows?.find((row) => row.version === version)?.ok;
}
