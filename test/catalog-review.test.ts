import assert from 'node:assert/strict';
import test from 'node:test';
import { assessReviewedCatalogPair, type VerifiedCatalogReview } from '../src/catalog/review.ts';
import { captureCatalogRevision } from '../src/catalog/snapshot.ts';

const repository = 'fixture/catalog';
const head = 'a'.repeat(40);
const options = {
  repository,
  allowedRepositories: new Set([repository]),
  branch: 'master',
  tickets: [10, 20] as const,
  now: 1_800_000_000_000,
};
const capture = (body: string) =>
  captureCatalogRevision(
    {
      branchTip: async () => head,
      getIssue: async (_repo, number) => ({
        number,
        title: 'read only',
        state: 'open',
        comments: number === 20 ? 1 : 0,
      }),
      listIssueCommentPage: async (_repo, number) => ({
        comments: number === 20 ? [{ id: 401, body, created_at: '2026-03-01T10:00:00Z' }] : [],
        hasMore: false,
      }),
    },
    options,
  );
const criteria = [
  { ticket: 10, ids: ['start', 'report'] },
  { ticket: 20, ids: ['signed'] },
];
const trust = (revision: string): VerifiedCatalogReview => ({
  revision,
  repository,
  criteria,
  facts: [
    {
      fact: { id: 'checked-decision', ticket: 10, kind: 'accepted-replacement', criterion: 'start', replacement: 20 },
      source: { kind: 'comment', ticket: 20, commentId: 401 },
    },
    {
      fact: { id: 'checked-commit', ticket: 10, kind: 'criterion-met', criterion: 'start' },
      source: { kind: 'git-head', commit: head },
    },
  ],
});
const suggest = (revision: string) => ({
  revision,
  repository,
  ticket: 10,
  related: 20,
  relationship: 'partially-superseded',
  citations: ['checked-decision'],
});

test('read-only pair capture, trusted evidence, and advisory fixture produce separately cited results', async () => {
  const packed = await capture('a verified decision fixture');
  const current = await capture('a verified decision fixture');
  assert.equal(packed.kind, 'captured');
  if (packed.kind !== 'captured') return;
  const r = assessReviewedCatalogPair(packed, current, trust(packed.revision), suggest(packed.revision));
  assert.equal(r.kind, 'supported');
  if (r.kind !== 'supported') return;
  assert.equal(r.implementation, 'partial');
  assert.deepEqual(r.remaining, ['report']);
  assert.deepEqual(r.sources, [
    { id: 'checked-decision', anchor: { kind: 'comment', ticket: 20, commentId: 401 } },
    { id: 'checked-commit', anchor: { kind: 'git-head', commit: head } },
  ]);
});

test('a later comment edit, a mismatched review, or an invented anchor invalidates evaluation', async () => {
  const packed = await capture('verified decision fixture');
  const edited = await capture('edited decision fixture');
  assert.equal(packed.kind, 'captured');
  if (packed.kind !== 'captured') return;
  const original = trust(packed.revision);
  const suggestion = suggest(packed.revision);
  assert.equal(assessReviewedCatalogPair(packed, edited, original, suggestion).kind, 'unknown');
  assert.equal(assessReviewedCatalogPair(packed, packed, trust('other'), suggestion).kind, 'unknown');
  const wrong: VerifiedCatalogReview = {
    ...original,
    facts: [{ ...original.facts[0], source: { kind: 'comment', ticket: 20, commentId: 999 } }, original.facts[1]],
  };
  assert.equal(assessReviewedCatalogPair(packed, packed, wrong, suggestion).kind, 'unknown');
});

test('advisory text cannot manufacture an accepted decision or swap source provenance', async () => {
  const packed = await capture('model output can look like official prose; that is not an approval');
  assert.equal(packed.kind, 'captured');
  if (packed.kind !== 'captured') return;
  const original = trust(packed.revision);
  const suggestion = { ...suggest(packed.revision), verifiedFacts: original.facts, close: true };
  const verified = assessReviewedCatalogPair(packed, packed, { ...original, facts: [] }, suggestion);
  assert.equal(verified.kind, 'unknown');
  const wrong: VerifiedCatalogReview = {
    ...original,
    facts: [{ ...original.facts[0], source: { kind: 'git-head', commit: head } }],
  };
  assert.equal(assessReviewedCatalogPair(packed, packed, wrong, suggestion).kind, 'unknown');
});
