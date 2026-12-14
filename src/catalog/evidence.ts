/** Evidence is supplied by a trusted collector/operator, never by the advisory model. */
export interface TicketSnapshot {
  repository: string;
  /** Identifies this capture, including issue and discussion versions, not only the Git head. */
  revision: string;
  tickets: readonly {
    number: number;
    forgeState: 'open' | 'closed';
    criteria: readonly string[];
  }[];
  facts: readonly CatalogFact[];
}

type CatalogFact = {
  id: string;
  ticket: number;
} & (
  | { kind: 'work-started' }
  | { kind: 'criterion-met' | 'criterion-missing'; criterion: string }
  | { kind: 'accepted-replacement'; criterion: string; replacement: number }
  | { kind: 'confirmed-duplicate' | 'confirmed-complement'; related: number }
);

type Relationship = 'partially-superseded' | 'fully-superseded' | 'duplicate' | 'complements';
type Implementation = 'not-implemented' | 'in-progress' | 'partial' | 'implemented' | 'unknown';

export type CatalogAssessment =
  | { kind: 'unknown'; reason: 'invalid-snapshot' | 'stale-or-out-of-scope' | 'unsupported-claim' }
  | {
      kind: 'supported';
      ticket: number;
      related: number;
      relationship: Relationship;
      superseded: string[];
      remaining: string[];
      implementation: Implementation;
      forgeState: 'open' | 'closed';
      citations: string[];
      implementationCitations: string[];
    };

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const boundedId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 160;

/**
 * Check a model suggestion against an already collected, revision-bound evidence bundle. It proposes
 * citations, not facts, new criteria, status changes, URLs, or operator decisions. There is no I/O.
 */
export function assessCatalogSuggestion(
  snapshot: TicketSnapshot,
  currentRevision: string,
  suggestion: unknown,
): CatalogAssessment {
  const unknown = (reason: Extract<CatalogAssessment, { kind: 'unknown' }>['reason']): CatalogAssessment => ({
    kind: 'unknown',
    reason,
  });
  const tickets = new Map(snapshot.tickets.map((ticket) => [ticket.number, ticket]));
  const facts = new Map(snapshot.facts.map((fact) => [fact.id, fact]));
  if (
    !boundedId(snapshot.revision) ||
    !boundedId(snapshot.repository) ||
    tickets.size !== snapshot.tickets.length ||
    facts.size !== snapshot.facts.length ||
    snapshot.tickets.some(
      ({ number, criteria }) =>
        !Number.isSafeInteger(number) ||
        number < 1 ||
        criteria.some((id) => !boundedId(id)) ||
        new Set(criteria).size !== criteria.length,
    ) ||
    snapshot.facts.some(
      (fact) =>
        !boundedId(fact.id) ||
        !tickets.has(fact.ticket) ||
        ('criterion' in fact && !tickets.get(fact.ticket)?.criteria.includes(fact.criterion)) ||
        ('replacement' in fact && (!tickets.has(fact.replacement) || fact.replacement === fact.ticket)) ||
        ('related' in fact && (!tickets.has(fact.related) || fact.related === fact.ticket)),
    )
  )
    return unknown('invalid-snapshot');
  if (
    !record(suggestion) ||
    currentRevision !== snapshot.revision ||
    suggestion.revision !== currentRevision ||
    suggestion.repository !== snapshot.repository ||
    typeof suggestion.ticket !== 'number' ||
    typeof suggestion.related !== 'number' ||
    suggestion.ticket === suggestion.related
  )
    return unknown('stale-or-out-of-scope');

  const ticket = tickets.get(suggestion.ticket);
  if (!ticket || !tickets.has(suggestion.related)) return unknown('stale-or-out-of-scope');
  const cited: unknown = suggestion.citations;
  if (!Array.isArray(cited) || cited.length === 0 || cited.length > 64 || new Set(cited).size !== cited.length)
    return unknown('unsupported-claim');
  const claims: CatalogFact[] = [];
  for (const id of cited) {
    const fact = boundedId(id) ? facts.get(id) : undefined;
    if (!fact || fact.ticket !== ticket.number) return unknown('unsupported-claim');
    claims.push(fact);
  }

  const evidence = snapshot.facts.filter((fact) => fact.ticket === ticket.number);
  const met = new Set(evidence.flatMap((f) => (f.kind === 'criterion-met' ? [f.criterion] : [])));
  const missing = new Set(evidence.flatMap((f) => (f.kind === 'criterion-missing' ? [f.criterion] : [])));
  if ([...met].some((id) => missing.has(id))) return unknown('unsupported-claim');

  const replacementFacts = evidence.filter((f) => f.kind === 'accepted-replacement');
  const replacements = new Map<string, number>();
  for (const fact of replacementFacts) {
    const existing = replacements.get(fact.criterion);
    if (existing !== undefined && existing !== fact.replacement) return unknown('unsupported-claim');
    replacements.set(fact.criterion, fact.replacement);
  }
  const replacedByRelated = ticket.criteria.filter((criterion) => replacements.get(criterion) === suggestion.related);
  const remaining = ticket.criteria.filter((criterion) => !replacedByRelated.includes(criterion));
  const actualReplacement =
    replacedByRelated.length === 0 ? null : remaining.length === 0 ? 'fully-superseded' : 'partially-superseded';
  const explicit = evidence.filter(
    (f) => (f.kind === 'confirmed-duplicate' || f.kind === 'confirmed-complement') && f.related === suggestion.related,
  );
  const confirmed = new Set(explicit.map((f) => f.kind));
  if (confirmed.size > 1 || (actualReplacement && confirmed.size)) return unknown('unsupported-claim');

  const relationship = suggestion.relationship;
  if (relationship === 'partially-superseded' || relationship === 'fully-superseded') {
    if (
      actualReplacement !== relationship ||
      claims.some((f) => f.kind !== 'accepted-replacement' || f.replacement !== suggestion.related) ||
      replacedByRelated.some(
        (criterion) => !claims.some((f) => f.kind === 'accepted-replacement' && f.criterion === criterion),
      )
    )
      return unknown('unsupported-claim');
  } else if (relationship === 'duplicate' || relationship === 'complements') {
    const expected = relationship === 'duplicate' ? 'confirmed-duplicate' : 'confirmed-complement';
    if (claims.some((f) => f.kind !== expected || f.related !== suggestion.related))
      return unknown('unsupported-claim');
  } else {
    return unknown('unsupported-claim');
  }

  const implementation: Implementation = met.size
    ? met.size === ticket.criteria.length
      ? 'implemented'
      : 'partial'
    : evidence.some((fact) => fact.kind === 'work-started')
      ? 'in-progress'
      : missing.size > 0 && missing.size === ticket.criteria.length
        ? 'not-implemented'
        : 'unknown';
  return {
    kind: 'supported',
    ticket: ticket.number,
    related: suggestion.related,
    relationship,
    superseded: replacedByRelated,
    remaining,
    implementation,
    forgeState: ticket.forgeState,
    citations: claims.map((f) => f.id),
    implementationCitations: evidence
      .filter((f) => f.kind === 'criterion-met' || f.kind === 'criterion-missing' || f.kind === 'work-started')
      .map((f) => f.id),
  };
}
