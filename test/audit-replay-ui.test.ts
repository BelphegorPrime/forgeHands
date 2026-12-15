// @ts-nocheck -- fixtures are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The audit replay panel: its state and its URLs as pure functions (the panel is JSX, which node does not load here), and the rules that
// the panel reads only the status session's audit routes, keeps no token, and renders server text as React text only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  completenessNotes,
  initialReplay,
  reduceReplay,
  replayUrl,
  ticketCorrelation,
  timelineUrl,
} from '../ui/src/lib/audit-replay.ts';

const selection = { repository: 'Owner/Repo', issue: 12 };
const EVENT = 'a'.repeat(64);

test('a selection reads its replay and clears what was shown for an earlier ticket', () => {
  let state = reduceReplay(initialReplay(), { type: 'select', selection });
  assert.equal(state.loading, true);
  const first = state.request;
  state = reduceReplay(state, {
    type: 'loaded',
    request: first,
    answer: { kind: 'replay', state: {}, events: [], completeness: {}, gaps: [], nonReplayable: [] },
  });
  assert.equal(state.answer.kind, 'replay');
  state = reduceReplay(state, { type: 'select', selection: { repository: 'owner/other', issue: 1 } });
  assert.equal(state.answer, null, 'a new ticket shows nothing of the old one');
  assert.equal(state.denied, false);
});

test('an answer of an older request is dropped, so a slow read cannot overwrite a newer cutoff', () => {
  let state = reduceReplay(initialReplay(), { type: 'select', selection });
  const old = state.request;
  state = reduceReplay(state, { type: 'cutoff', asOf: '2026-01-01T00:00:00.000Z', asOfEvent: '' });
  state = reduceReplay(state, { type: 'loaded', request: old, answer: { kind: 'not_found' } });
  assert.equal(state.answer, null, 'the answer of the earlier cutoff is ignored');
  assert.equal(state.loading, true);
  state = reduceReplay(state, { type: 'failed', request: old });
  assert.equal(state.failed, false, 'a failure of an older request is ignored too');
});

test('a denial shows nothing and says so; clearing the panel forgets the ticket', () => {
  let state = reduceReplay(initialReplay(), { type: 'select', selection });
  state = reduceReplay(state, { type: 'denied', request: state.request });
  assert.equal(state.denied, true);
  assert.equal(state.answer, null);
  state = reduceReplay(state, { type: 'clear' });
  assert.equal(state.selection, null);
  assert.equal(state.denied, false);
});

test('the replay URL carries the ticket and one cutoff, never both, and nothing for malformed input', () => {
  assert.equal(replayUrl(selection, {}), '/api/audit/replay?repository=owner%2Frepo&issue=12');
  assert.equal(
    replayUrl(selection, { asOf: '2026-01-02T03:04:00.000Z' }),
    '/api/audit/replay?repository=owner%2Frepo&issue=12&as_of=2026-01-02T03%3A04%3A00.000Z',
  );
  assert.equal(
    replayUrl(selection, { asOfEvent: EVENT }),
    `/api/audit/replay?repository=owner%2Frepo&issue=12&as_of_event=${EVENT}`,
  );
  assert.equal(replayUrl(selection, { asOf: '2026-01-02T00:00:00.000Z', asOfEvent: EVENT }), null);
  assert.equal(replayUrl(selection, { asOfEvent: 'not-an-event' }), null);
  assert.equal(replayUrl(selection, { asOf: 'yesterday' }), null);
  assert.equal(replayUrl({ repository: 'no-slash', issue: 1 }, {}), null);
  assert.equal(replayUrl({ repository: 'owner/repo', issue: 0 }, {}), null);
  assert.equal(replayUrl({ repository: 'owner/repo', issue: 1.5 }, {}), null);
});

test('the timeline reads only the ticket correlation, one page at a time', () => {
  assert.equal(ticketCorrelation(selection), 'owner/repo#12');
  assert.equal(
    timelineUrl(selection, null),
    '/api/audit?repository=owner%2Frepo&correlation=owner%2Frepo%2312&limit=50',
  );
  assert.equal(
    timelineUrl(selection, 'cursor-2', 20),
    '/api/audit?repository=owner%2Frepo&correlation=owner%2Frepo%2312&limit=20&cursor=cursor-2',
  );
  assert.equal(timelineUrl({ repository: 'bad', issue: 1 }, null), null);
});

test('the panel says when a ticket has no history, when evidence is pruned, and when the cutoff leaves events out', () => {
  assert.deepEqual(completenessNotes({ kind: 'not_found' }), ['No recorded history for this ticket.']);
  const notes = completenessNotes({
    kind: 'replay',
    state: {},
    events: [{ sequence: 1 }],
    completeness: { missingPrefix: true, truncated: true, highWaterSequence: 9 },
    gaps: [{ kind: 'pruned', sequence: 2 }],
    nonReplayable: [{ kind: 'external' }],
  });
  assert.equal(notes.length, 4);
  assert.match(notes[0], /pruned by retention/);
  assert.deepEqual(
    completenessNotes({
      kind: 'replay',
      state: {},
      events: [],
      completeness: { missingPrefix: false, truncated: false, highWaterSequence: 0 },
      gaps: [],
      nonReplayable: [],
    }),
    ['No events are retained up to this point.'],
  );
});

test('the panel keeps no token, reads with same-origin credentials only, and never renders HTML from the server', () => {
  const source = readFileSync(new URL('../ui/src/components/audit-replay.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /dangerouslySetInnerHTML/);
  assert.doesNotMatch(source, /localStorage|sessionStorage|document\.cookie/);
  assert.doesNotMatch(source, /authorization|bearer/i);
  assert.match(source, /credentials: 'same-origin'/);
  assert.doesNotMatch(source, /method:\s*'(POST|PUT|PATCH|DELETE)'/);
});
