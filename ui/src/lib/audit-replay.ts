// The audit replay panel as pure data: which ticket is selected, the cutoff of its replay, the request that the shown answer belongs to, and
// the URLs of the two reads (the replay of one ticket, and one page of its timeline). Only the answer of the newest request is applied, and
// a change of ticket or a denial clears what was loaded, so nothing of one ticket is shown under another.
export type ReplayEvent = {
  sequence: number;
  eventId: string;
  correlationId: string;
  type: string;
  outcome: string;
  reasonCode: string;
  occurredAt: string;
  actor: string;
  source: string;
};
export type ReplayGap = { kind: string; sequence?: number };
export type ReplayAnswer =
  | {
      kind: 'replay';
      state: { status: string; holdActive: boolean; merged: boolean; reverted: boolean; asOfSequence: number };
      events: ReplayEvent[];
      completeness: { missingPrefix: boolean; truncated: boolean; highWaterSequence: number };
      gaps: ReplayGap[];
      nonReplayable: { kind: string; sequence?: number }[];
    }
  | { kind: 'not_found' };

export type Selection = { repository: string; issue: number };
export type ReplayState = {
  selection: Selection | null;
  asOf: string;
  asOfEvent: string;
  request: number;
  loading: boolean;
  denied: boolean;
  failed: boolean;
  answer: ReplayAnswer | null;
};
export type ReplayAction =
  | { type: 'select'; selection: Selection }
  | { type: 'cutoff'; asOf: string; asOfEvent: string }
  | { type: 'loaded'; request: number; answer: ReplayAnswer }
  | { type: 'denied'; request: number }
  | { type: 'failed'; request: number }
  | { type: 'clear' };

const REPOSITORY = /^[a-z0-9._-]{1,100}\/[a-z0-9._-]{1,100}$/i;
const EVENT_ID = /^(?:[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export function initialReplay(): ReplayState {
  return {
    selection: null,
    asOf: '',
    asOfEvent: '',
    request: 0,
    loading: false,
    denied: false,
    failed: false,
    answer: null,
  };
}

// Nothing of an earlier selection survives a change of ticket: the answer, the denial and the failure are cleared with the request count.
export function reduceReplay(state: ReplayState, action: ReplayAction): ReplayState {
  switch (action.type) {
    case 'select':
      return { ...initialReplay(), selection: action.selection, request: state.request + 1, loading: true };
    case 'cutoff':
      return {
        ...state,
        asOf: action.asOf,
        asOfEvent: action.asOfEvent,
        request: state.request + 1,
        loading: true,
        answer: null,
        denied: false,
        failed: false,
      };
    case 'loaded':
      if (action.request !== state.request) return state;
      return { ...state, loading: false, failed: false, denied: false, answer: action.answer };
    case 'denied':
      if (action.request !== state.request) return state;
      return { ...state, loading: false, denied: true, failed: false, answer: null };
    case 'failed':
      if (action.request !== state.request) return state;
      return { ...state, loading: false, failed: true, answer: null };
    case 'clear':
      return { ...initialReplay(), request: state.request + 1 };
  }
}

// The canonical correlation of a ticket: the same form the server writes for its events.
export function ticketCorrelation(selection: Selection): string {
  return `${selection.repository.toLowerCase()}#${selection.issue}`;
}

// The replay URL of a selection, with an event or a UTC time as the cutoff (not both). Malformed input gives null: nothing is requested.
export function replayUrl(selection: Selection, cutoff: { asOf?: string; asOfEvent?: string }): string | null {
  if (!REPOSITORY.test(selection.repository) || !Number.isSafeInteger(selection.issue) || selection.issue < 1)
    return null;
  const params = new URLSearchParams({
    repository: selection.repository.toLowerCase(),
    issue: String(selection.issue),
  });
  if (cutoff.asOf && cutoff.asOfEvent) return null;
  if (cutoff.asOf) {
    const millis = Date.parse(cutoff.asOf);
    if (!Number.isFinite(millis)) return null;
    params.set('as_of', new Date(millis).toISOString());
  }
  if (cutoff.asOfEvent) {
    if (!EVENT_ID.test(cutoff.asOfEvent)) return null;
    params.set('as_of_event', cutoff.asOfEvent);
  }
  return '/api/audit/replay?' + params.toString();
}

// One page of the ticket's own timeline: the correlation is the ticket's, so a page never holds another ticket's events.
export function timelineUrl(selection: Selection, cursor: string | null, limit = 50): string | null {
  if (!REPOSITORY.test(selection.repository) || !Number.isSafeInteger(selection.issue) || selection.issue < 1)
    return null;
  const params = new URLSearchParams({
    repository: selection.repository.toLowerCase(),
    correlation: ticketCorrelation(selection),
    limit: String(limit),
  });
  if (cursor) params.set('cursor', cursor);
  return '/api/audit?' + params.toString();
}

// What the panel says about a loaded answer: a missing ticket is not an empty history, and missing or pruned evidence is said as such.
export function completenessNotes(answer: ReplayAnswer): string[] {
  if (answer.kind === 'not_found') return ['No recorded history for this ticket.'];
  const notes: string[] = [];
  if (answer.completeness.missingPrefix)
    notes.push('Earlier events were pruned by retention; the history is incomplete.');
  if (answer.completeness.truncated) notes.push('The cutoff leaves out later events.');
  if (answer.gaps.length) notes.push(`${answer.gaps.length} gap marker(s) in the retained evidence.`);
  if (answer.nonReplayable.length)
    notes.push(`${answer.nonReplayable.length} external result(s) cannot be reconstructed.`);
  if (!answer.events.length) notes.push('No events are retained up to this point.');
  return notes;
}
