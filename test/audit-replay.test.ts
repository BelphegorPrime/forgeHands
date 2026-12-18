import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AuditEvent, AuditSnapshot } from '#src/store/audit.js';
import { type AuditReplay, type AuditReplaySelector, projectAudit } from '#src/store/audit-replay.js';

async function loadFixture(): Promise<AuditSnapshot> {
  const text = await readFile(join('test/fixtures/audit-ticket.json'), 'utf8');
  return JSON.parse(text) as AuditSnapshot;
}

const SELECTOR: AuditReplaySelector = { repository: 'marcel/forgehands', issue: 42 };
const FIXTURE_HEAD = 'abcdef0123456789abcdef0123456789abcdef01';
const REVERT_REVISION = '0123456789abcdef0123456789abcdef01234567';

function replay(snapshot: AuditSnapshot, selector: AuditReplaySelector = SELECTOR): AuditReplay {
  const result = projectAudit(snapshot, selector);
  assert.equal(result.kind, 'replay');
  return result as AuditReplay;
}

function eventAt(snapshot: AuditSnapshot, sequence: number): AuditEvent {
  const event = snapshot.events.find((candidate) => candidate.sequence === sequence);
  assert.ok(event, `fixture has an event at sequence ${sequence}`);
  return event;
}

test('full projection reconstructs the ticket through merge and revert', async () => {
  const snapshot = await loadFixture();
  const result = replay(snapshot);
  assert.equal(result.state.asOfSequence, 10);
  assert.equal(result.state.merged, true);
  assert.equal(result.state.reverted, true);
  assert.equal(result.state.status, 'resumed');
  assert.equal(result.state.holdActive, false);
  assert.equal(result.state.lastDispatch, 'marcel/forgehands#pr42');
  assert.deepEqual(result.state.lastReview, { outcome: 'accepted', time: '2026-01-02T06:00:00.000Z' });
  assert.deepEqual(result.state.lastResolution, { outcome: 'accepted', time: '2026-01-02T07:00:00.000Z' });
  assert.equal(result.events.length, 10);
  assert.deepEqual(
    result.events.map((event) => event.sequence),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  );
  for (let index = 1; index < result.events.length; index += 1) {
    assert.ok(
      Date.parse(result.events[index].occurredAt) > Date.parse(result.events[index - 1].occurredAt),
      `event ${result.events[index].sequence} is later than the previous event`,
    );
  }
  const provenance = result.events.filter(
    (event) =>
      (event.type === 'review' && event.outcome === 'accepted') || event.type === 'merge' || event.type === 'revert',
  );
  assert.deepEqual(
    provenance.map((event) => ({ type: event.type, sequence: event.sequence, revision: event.revision })),
    [
      { type: 'review', sequence: 7, revision: FIXTURE_HEAD },
      { type: 'merge', sequence: 9, revision: FIXTURE_HEAD },
      { type: 'revert', sequence: 10, revision: REVERT_REVISION },
    ],
  );
  const revert = provenance[2];
  assert.ok(revert);
  assert.equal(revert.reasonCode, 'completed');
  assert.deepEqual(
    result.events.map((event) => event.correlationId),
    ['marcel/forgehands#issue42', ...Array.from({ length: 9 }, () => 'marcel/forgehands#pr42')],
  );
  assert.deepEqual(
    result.events
      .filter((event) => event.evidence !== undefined)
      .map((event) => ({ sequence: event.sequence, evidence: event.evidence })),
    [
      { sequence: 3, evidence: [{ kind: 'review', id: 7 }] },
      { sequence: 7, evidence: [{ kind: 'review', id: 9 }] },
      { sequence: 9, evidence: [{ kind: 'pull_request', id: 42 }] },
      { sequence: 10, evidence: [{ kind: 'pull_request', id: 43 }] },
    ],
  );
  assert.deepEqual(result.completeness, {
    retainedFromSequence: 1,
    highWaterSequence: 10,
    boundarySequence: undefined,
    missingPrefix: false,
    truncated: false,
  });
});

test('event boundary is inclusive at merge and excludes later revert', async () => {
  const snapshot = await loadFixture();
  const merge = eventAt(snapshot, 9);
  const result = replay(snapshot, { ...SELECTOR, asOfEventId: merge.eventId });
  assert.equal(result.state.asOfSequence, 9);
  assert.equal(result.state.merged, true);
  assert.equal(result.state.reverted, false);
  assert.equal(result.events.length, 9);
  assert.equal(result.completeness.boundarySequence, 9);
  assert.equal(result.completeness.truncated, true);
});

test('event boundary inclusive one before merge excludes merge', async () => {
  const snapshot = await loadFixture();
  const resolution = eventAt(snapshot, 8);
  const result = replay(snapshot, { ...SELECTOR, asOfEventId: resolution.eventId });
  assert.equal(result.state.asOfSequence, 8);
  assert.equal(result.state.merged, false);
  assert.equal(result.events.length, 8);
});

test('asOf timestamp keeps sequence order and includes an event at the exact time', async () => {
  const snapshot = await loadFixture();
  const atMerge = new Date('2026-01-02T08:00:00.000Z').toISOString();
  const result = replay(snapshot, { ...SELECTOR, asOf: atMerge });
  assert.equal(result.state.asOfSequence, 9);
  assert.equal(result.state.merged, true);
});

test('asOf before the first event returns an empty, bounded replay', async () => {
  const snapshot = await loadFixture();
  const beforeAll = new Date('2026-01-01T00:00:00.000Z').toISOString();
  const result = replay(snapshot, { ...SELECTOR, asOf: beforeAll });
  assert.equal(result.events.length, 0);
  assert.equal(result.state.asOfSequence, 0);
  assert.equal(result.completeness.boundarySequence, 0);
  assert.equal(result.completeness.truncated, true);
});

test('asOf timestamp with the same time keeps sequence order for ties', async () => {
  const snapshot = await loadFixture();
  // Give the second hold the retry's recorded time: sequence 5 then 6 decide the state.
  const tied: AuditSnapshot = {
    ...snapshot,
    events: snapshot.events.map((event) =>
      event.sequence === 6 ? { ...event, occurredAt: eventAt(snapshot, 5).occurredAt } : event,
    ),
  };
  const atTie = new Date('2026-01-02T04:00:00.000Z').toISOString();
  const result = replay(tied, { ...SELECTOR, asOf: atTie });
  assert.equal(result.state.asOfSequence, 6);
  assert.equal(result.state.holdActive, false);
  assert.equal(result.state.status, 'resumed');
});

test('absent event id returns a typed not-found result', async () => {
  const snapshot = await loadFixture();
  const result = projectAudit(snapshot, { ...SELECTOR, asOfEventId: '0'.repeat(64) });
  assert.equal(result.kind, 'not_found');
});

test('event of another ticket is not a valid boundary', async () => {
  const snapshot = await loadFixture();
  const result = projectAudit(snapshot, {
    repository: 'marcel/forgehands',
    issue: 43,
    asOfEventId: eventAt(snapshot, 1).eventId,
  });
  assert.equal(result.kind, 'not_found');
});

test('ticket without evidence returns a typed not-found result', async () => {
  const snapshot = await loadFixture();
  const result = projectAudit(snapshot, { repository: 'other/repo', issue: 999 });
  assert.equal(result.kind, 'not_found');
});

test('the same input gives the same output', async () => {
  const snapshot = await loadFixture();
  assert.deepEqual(projectAudit(snapshot, SELECTOR), projectAudit(snapshot, SELECTOR));
});

test('projection does not mutate the snapshot or its events', async () => {
  const snapshot = await loadFixture();
  const before = JSON.parse(JSON.stringify(snapshot));
  const result = replay(snapshot);
  assert.deepEqual(snapshot, before);
  // Mutating the returned copy must not reach the input.
  result.events[0].repository = 'mutated/repo';
  assert.deepEqual(snapshot, before);
});

test('accepted hold is visible, a later refusal releases it', async () => {
  const snapshot = await loadFixture();
  const accepted = replay(snapshot, { ...SELECTOR, asOfEventId: eventAt(snapshot, 4).eventId });
  assert.equal(accepted.state.holdActive, true);
  const refused = replay(snapshot, { ...SELECTOR, asOfEventId: eventAt(snapshot, 6).eventId });
  assert.equal(refused.state.holdActive, false);
});

test('retry is visible as resumed, not as a completed resolution', async () => {
  const snapshot = await loadFixture();
  const result = replay(snapshot, { ...SELECTOR, asOfEventId: eventAt(snapshot, 5).eventId });
  assert.equal(result.state.status, 'resumed');
  assert.equal(result.state.merged, false);
  assert.equal(result.state.lastResolution, undefined);
});

test('unknown external review is flagged and not promoted to an accepted review', async () => {
  const snapshot = await loadFixture();
  const result = replay(snapshot, { ...SELECTOR, asOfEventId: eventAt(snapshot, 3).eventId });
  assert.equal(result.state.lastReview, undefined);
  assert.ok(result.nonReplayable.some((entry) => entry.kind === 'unreconstructible_external' && entry.sequence === 3));
});

test('intent outcome is never promoted to success', async () => {
  const snapshot = await loadFixture();
  const intent: AuditEvent = { ...eventAt(snapshot, 7), outcome: 'intent' };
  const withIntent: AuditSnapshot = {
    ...snapshot,
    events: snapshot.events.map((event) => (event.sequence === 7 ? intent : event)),
  };
  const result = replay(withIntent, { ...SELECTOR, asOfEventId: intent.eventId });
  assert.equal(result.state.lastReview, undefined);
  assert.equal(result.state.merged, false);
});

test('a refused merge does not set merged', async () => {
  const snapshot = await loadFixture();
  const refused: AuditEvent = { ...eventAt(snapshot, 9), outcome: 'rejected' };
  const withRefusal: AuditSnapshot = {
    ...snapshot,
    events: snapshot.events.map((event) => (event.sequence === 9 ? refused : event)),
  };
  const result = replay(withRefusal, { ...SELECTOR, asOfEventId: refused.eventId });
  assert.equal(result.state.merged, false);
});

test('an unknown dispatch does not claim the ticket', async () => {
  const snapshot = await loadFixture();
  const unknown: AuditEvent = { ...eventAt(snapshot, 2), outcome: 'unknown' };
  const withUnknown: AuditSnapshot = {
    ...snapshot,
    events: snapshot.events.map((event) => (event.sequence === 2 ? unknown : event)),
  };
  const result = replay(withUnknown, { ...SELECTOR, asOfEventId: unknown.eventId });
  assert.equal(result.state.status, 'open');
  assert.equal(result.state.lastDispatch, undefined);
});

test('pull request evidence without a ticket link is flagged', async () => {
  const snapshot = await loadFixture();
  const unlinked: AuditEvent = {
    ...eventAt(snapshot, 9),
    eventId: 'b'.repeat(64),
    sequence: 11,
    issue: undefined,
    pullRequest: 44,
  };
  const withUnlinked: AuditSnapshot = {
    ...snapshot,
    highWaterSequence: 11,
    events: [...snapshot.events, unlinked],
  };
  const result = replay(withUnlinked);
  assert.ok(result.nonReplayable.some((entry) => entry.kind === 'unlinked_pr' && entry.sequence === 11));
});

test('corrupt recorded evidence stays explicit', async () => {
  const snapshot = await loadFixture();
  const result = replay(snapshot, { ...SELECTOR, asOfEventId: eventAt(snapshot, 9).eventId });
  assert.ok(result.gaps.some((gap) => gap.kind === 'corrupt_record' && gap.sequence === 3));
  assert.ok(result.nonReplayable.some((entry) => entry.kind === 'corrupt_record' && entry.sequence === 3));
});

test('pruned prefix is reported and not replayed', async () => {
  const snapshot = await loadFixture();
  const pruned: AuditSnapshot = {
    ...snapshot,
    retainedFromSequence: 9,
    events: snapshot.events.filter((event) => event.sequence >= 9),
  };
  const result = replay(pruned);
  assert.equal(result.completeness.missingPrefix, true);
  assert.equal(result.events.length, 2);
  assert.equal(result.state.merged, true);
  assert.equal(result.state.reverted, true);
});

test('gaps outside the boundary are excluded', async () => {
  const snapshot = await loadFixture();
  const result = replay(snapshot, { ...SELECTOR, asOfEventId: eventAt(snapshot, 2).eventId });
  assert.equal(result.completeness.truncated, true);
  assert.equal(result.gaps.length, 0);
});
