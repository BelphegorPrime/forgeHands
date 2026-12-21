import type { ReviewerFamilyPolicy } from '../types.ts';

// Where the family of the model that executed an attempt comes from. Only an attempt-bound field of the authenticated
// OpenHands API counts; anything else leaves the origin unknown.
export type FamilyEvidence = { origin: 'attempt'; family: string } | { origin: 'unknown' };

export type FamilyDecision =
  | { action: 'none' }
  | { action: 'pass' }
  | { action: 'report'; reason: 'unknown' | 'same_family' }
  | { action: 'hold'; reason: 'unknown' | 'same_family' };

export const UNKNOWN_FAMILY: FamilyEvidence = { origin: 'unknown' };

// The conversation read of the deployed OpenHands version names no executed-model field in this repository (the
// requested model in agent.llm.model is the configured alias, not what ran). Until the operator supplies the version and a
// redacted example, every attempt is unknown. This function is the one seam where that field gets read.
export function attemptFamily(_conversation: unknown): FamilyEvidence {
  return UNKNOWN_FAMILY;
}

// The families of the reviewer and the worker that produced one head of a pull request. The merge path asks for it only when the
// policy is not off, and it is asked again on every look: nothing about a family is kept between looks, so a restart cannot carry a pass.
export type FamilyPair = { reviewer: FamilyEvidence; worker: FamilyEvidence };
export type FamilyLookup = (repository: string, number: number, sha: string) => Promise<FamilyPair>;

// Until the attempt-bound field is read (see attemptFamily), the lookup answers unknown on both sides.
export const unknownFamilyLookup: FamilyLookup = async () => ({ reviewer: UNKNOWN_FAMILY, worker: UNKNOWN_FAMILY });

// A requested alias, a route name, a provider or a gateway header is never proof of a family, so this decides only from the
// evidence it is given. Unknown on either side is reported (preferred) or holds the run (required); same family is the same.
export function reviewerFamilyDecision(
  policy: ReviewerFamilyPolicy,
  reviewer: FamilyEvidence,
  worker: FamilyEvidence,
): FamilyDecision {
  switch (policy) {
    case 'off':
      return { action: 'none' };
    case 'preferred':
    case 'required': {
      let reason: 'unknown' | 'same_family';
      if (reviewer.origin === 'unknown' || worker.origin === 'unknown') reason = 'unknown';
      else if (reviewer.family === worker.family) reason = 'same_family';
      else return { action: 'pass' };
      return policy === 'required' ? { action: 'hold', reason } : { action: 'report', reason };
    }
  }
}
