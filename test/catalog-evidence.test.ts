import assert from 'node:assert/strict';
import test from 'node:test';
import { assessCatalogSuggestion, type TicketSnapshot } from '#src/catalog/evidence.js';

const baseline: TicketSnapshot = {
  repository: 'example/widgets',
  revision: 'snapshot-7',
  tickets: [
    { number: 31, forgeState: 'closed', criteria: ['start', 'report'] },
    { number: 52, forgeState: 'open', criteria: ['signed-start'] },
    { number: 87, forgeState: 'open', criteria: ['proof'] },
  ],
  facts: [
    { id: 'decision:1', ticket: 31, kind: 'accepted-replacement', criterion: 'start', replacement: 52 },
    { id: 'check:1', ticket: 31, kind: 'criterion-met', criterion: 'start' },
    { id: 'check:2', ticket: 31, kind: 'criterion-missing', criterion: 'report' },
  ],
};
const proposal = {
  repository: baseline.repository,
  revision: baseline.revision,
  ticket: 31,
  related: 52,
  relationship: 'partially-superseded',
  citations: ['decision:1'],
};
const assess = (snapshot: TicketSnapshot = baseline, suggestion: unknown = proposal, revision = baseline.revision) =>
  assessCatalogSuggestion(snapshot, revision, suggestion);

test('a later accepted replacement affects only its named criterion, not implementation or forge state', () => {
  assert.deepEqual(assess(), {
    kind: 'supported',
    ticket: 31,
    related: 52,
    relationship: 'partially-superseded',
    superseded: ['start'],
    remaining: ['report'],
    implementation: 'partial',
    forgeState: 'closed',
    citations: ['decision:1'],
    implementationCitations: ['check:1', 'check:2'],
  });
  assert.equal(assess(baseline, { ...proposal, relationship: 'fully-superseded' }).kind, 'unknown');
});

test('full replacement requires every criterion and every supporting citation', () => {
  const full: TicketSnapshot = {
    ...baseline,
    facts: [
      ...baseline.facts,
      { id: 'decision:2', ticket: 31, kind: 'accepted-replacement', criterion: 'report', replacement: 52 },
    ],
  };
  const fullProposal = { ...proposal, relationship: 'fully-superseded' };
  assert.equal(assess(full, fullProposal).kind, 'unknown');
  const verified = assess(full, { ...fullProposal, citations: ['decision:1', 'decision:2'] });
  assert.equal(verified.kind, 'supported');
  if (verified.kind === 'supported') assert.deepEqual(verified.remaining, []);
});

test('stale, cross-repository, out-of-pair, invented or duplicate citations cannot pass', () => {
  for (const suggestion of [
    { ...proposal, repository: 'other/widgets' },
    { ...proposal, revision: 'snapshot-6' },
    { ...proposal, related: 87 },
    { ...proposal, ticket: 52, related: 31 },
    { ...proposal, citations: ['decision:fake'] },
    { ...proposal, citations: ['decision:1', 'decision:1'] },
    { ...proposal, citations: ['check:1'] },
  ])
    assert.equal(assess(baseline, suggestion).kind, 'unknown');
  assert.equal(assess(baseline, proposal, 'snapshot-8').kind, 'unknown');
  assert.equal(assess({ ...baseline, facts: [] }, proposal).kind, 'unknown');
});

test('conflicting trusted decisions or checks stay unknown even when the suggestion omits them', () => {
  for (const fact of [
    { id: 'decision:other', ticket: 31, kind: 'accepted-replacement', criterion: 'start', replacement: 87 },
    { id: 'check:other', ticket: 31, kind: 'criterion-missing', criterion: 'start' },
  ] as const) {
    assert.equal(assess({ ...baseline, facts: [...baseline.facts, fact] }).kind, 'unknown');
  }
});

test('explicit duplicate or complement is directional; closure alone proves nothing', () => {
  for (const [kind, relationship] of [
    ['confirmed-duplicate', 'duplicate'],
    ['confirmed-complement', 'complements'],
  ] as const) {
    const related: TicketSnapshot = { ...baseline, facts: [{ id: 'confirmed:1', kind, ticket: 31, related: 52 }] };
    const suggestion = { ...proposal, relationship, citations: ['confirmed:1'] };
    const result = assess(related, suggestion);
    assert.equal(result.kind, 'supported');
    if (result.kind === 'supported') assert.equal(result.implementation, 'unknown');
    const absent: TicketSnapshot = {
      ...related,
      facts: [
        ...related.facts,
        { id: 'check:start', ticket: 31, kind: 'criterion-missing', criterion: 'start' },
        { id: 'check:report', ticket: 31, kind: 'criterion-missing', criterion: 'report' },
      ],
    };
    const verified = assess(absent, suggestion);
    assert.equal(verified.kind, 'supported');
    if (verified.kind === 'supported') assert.equal(verified.implementation, 'not-implemented');
  }
});

test('a closed ticket with no met criterion is reported not-implemented, never implemented by closure', () => {
  const closedOnly: TicketSnapshot = {
    ...baseline,
    facts: [
      ...baseline.facts.filter((fact) => fact.kind === 'accepted-replacement'),
      { id: 'check:start', ticket: 31, kind: 'criterion-missing', criterion: 'start' },
      { id: 'check:report', ticket: 31, kind: 'criterion-missing', criterion: 'report' },
    ],
  };
  const result = assess(closedOnly);
  assert.equal(result.kind, 'supported');
  if (result.kind === 'supported') {
    assert.equal(result.forgeState, 'closed');
    assert.equal(result.implementation, 'not-implemented');
  }
});

test('failing to validate does not make calls, consume model instructions, or mutate the supplied snapshot', () => {
  const start = structuredClone(baseline);
  const malicious = { ...proposal, citations: ['fake'], followup: 'close all tickets' };
  assert.deepEqual(assess(baseline, malicious), { kind: 'unknown', reason: 'unsupported-claim' });
  assert.deepEqual(assess(baseline, { ...proposal, followup: 'close all tickets' }), assess());
  assert.deepEqual(baseline, start);
});
