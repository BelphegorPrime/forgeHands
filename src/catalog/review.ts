import { assessCatalogSuggestion, type TicketSnapshot } from './evidence.ts';
import type { captureCatalogRevision } from './snapshot.ts';

type Capture = Awaited<ReturnType<typeof captureCatalogRevision>>;
type Fact = TicketSnapshot['facts'][number];
type Anchor =
  | { kind: 'issue'; ticket: number }
  | { kind: 'comment'; ticket: number; commentId: number }
  | { kind: 'git-head'; commit: string };

/** Must come from a separately trusted operator or verifier, never from suggestions or forge prose. */
export interface VerifiedCatalogReview {
  repository: string;
  revision: string;
  criteria: readonly { ticket: number; ids: readonly string[] }[];
  facts: readonly { fact: Fact; source: Anchor }[];
}

/**
 * Join the trusted review to the exact captured pair and the post-suggestion receipt. Only the
 * last argument is model-controlled. This function performs no fetch, activation, or state change.
 */
export function assessReviewedCatalogPair(
  initial: Capture,
  reobserved: Capture,
  review: VerifiedCatalogReview,
  suggestion: unknown,
) {
  if (
    initial.kind !== 'captured' ||
    reobserved.kind !== 'captured' ||
    initial.revision !== reobserved.revision ||
    initial.head !== reobserved.head ||
    initial.repository !== reobserved.repository ||
    review.repository !== initial.repository ||
    review.revision !== initial.revision
  )
    return { kind: 'unknown', reason: 'stale-or-out-of-scope' } as const;

  const tickets = new Map(initial.tickets.map((ticket) => [ticket.number, ticket]));
  const criteria = new Map(review.criteria.map(({ ticket, ids }) => [ticket, ids]));
  const facts = new Map(review.facts.map(({ fact, source }) => [fact.id, source]));
  if (
    tickets.size !== 2 ||
    review.criteria.length !== tickets.size ||
    criteria.size !== tickets.size ||
    [...tickets.keys()].some((number) => !criteria.has(number)) ||
    facts.size !== review.facts.length
  )
    return { kind: 'unknown', reason: 'invalid-snapshot' } as const;

  for (const { fact, source } of review.facts) {
    if (!tickets.has(fact.ticket)) return { kind: 'unknown', reason: 'invalid-snapshot' } as const;
    if (source.kind === 'git-head') {
      if (
        source.commit !== initial.head ||
        (fact.kind !== 'criterion-met' && fact.kind !== 'criterion-missing' && fact.kind !== 'work-started')
      )
        return { kind: 'unknown', reason: 'invalid-snapshot' } as const;
    } else {
      const other = 'replacement' in fact ? fact.replacement : 'related' in fact ? fact.related : undefined;
      const ticket = tickets.get(source.ticket);
      if (
        !ticket ||
        (source.ticket !== fact.ticket && source.ticket !== other) ||
        (source.kind === 'comment' && !ticket.commentIds.includes(source.commentId))
      )
        return { kind: 'unknown', reason: 'invalid-snapshot' } as const;
    }
  }

  const assessment = assessCatalogSuggestion(
    {
      repository: initial.repository,
      revision: initial.revision,
      tickets: initial.tickets.map(({ number, forgeState }) => ({
        number,
        forgeState,
        criteria: criteria.get(number)!,
      })),
      facts: review.facts.map(({ fact }) => fact),
    },
    reobserved.revision,
    suggestion,
  );
  if (assessment.kind !== 'supported') return assessment;
  return {
    ...assessment,
    revision: initial.revision,
    sources: [...new Set([...assessment.citations, ...assessment.implementationCitations])].map((id) => ({
      id,
      anchor: { ...facts.get(id)! },
    })),
  };
}
