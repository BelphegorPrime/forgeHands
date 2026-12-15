import { type FormEvent, useEffect, useReducer, useRef, useState } from 'react';
import {
  type ReplayAnswer,
  type ReplayEvent,
  completenessNotes,
  initialReplay,
  reduceReplay,
  replayUrl,
  timelineUrl,
} from '../lib/audit-replay.ts';

// The read-only replay of one ticket: its recorded events in sequence order, the state projected at a cutoff, and what the evidence cannot
// show. It reads the status session's audit routes only when a ticket is selected on purpose. Nothing here changes the ledger, and no token is
// asked for or kept. A denial (no token, or a closed audit) clears what was loaded; every value from the server is React text.
export function AuditReplayPanel() {
  const [state, dispatch] = useReducer(reduceReplay, undefined, initialReplay);
  const [repository, setRepository] = useState('');
  const [issue, setIssue] = useState('');
  const [asOf, setAsOf] = useState('');
  const [asOfEvent, setAsOfEvent] = useState('');
  const [cursors, setCursors] = useState<string[]>([]);
  const [events, setEvents] = useState<ReplayEvent[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [formError, setFormError] = useState('');
  const pageRequest = useRef(0);

  // The replay of the selection, read again at each cutoff or selection change; the request counter drops answers of older requests.
  useEffect(() => {
    if (!state.selection) return;
    const url = replayUrl(state.selection, { asOf: state.asOf || undefined, asOfEvent: state.asOfEvent || undefined });
    if (!url) return;
    const controller = new AbortController();
    const request = state.request;
    read(url, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (result.status === 'ok') dispatch({ type: 'loaded', request, answer: result.body as ReplayAnswer });
      else if (result.status === 'denied') dispatch({ type: 'denied', request });
      else if (result.status === 'missing') dispatch({ type: 'loaded', request, answer: { kind: 'not_found' } });
      else dispatch({ type: 'failed', request });
    });
    return () => controller.abort();
    // Only a new request starts a read; the selection and cutoff it reads are the ones of that request.
  }, [state.request]);

  // The first page of the ticket's timeline, and the following ones on demand.
  useEffect(() => {
    if (!state.selection) return;
    loadPage(state.selection, cursors.at(-1) ?? null);
  }, [state.request, cursors.length]);

  async function loadPage(selection: { repository: string; issue: number }, cursor: string | null) {
    const url = timelineUrl(selection, cursor);
    if (!url) return;
    // Every new page request (a new selection, cutoff or cursor) makes the earlier ones stale.
    const mine = ++pageRequest.current;
    const result = await read(url);
    if (mine !== pageRequest.current) return;
    if (result.status !== 'ok') {
      setEvents([]);
      setNext(null);
      return;
    }
    const body = result.body as { events: ReplayEvent[]; nextCursor: string | null };
    setEvents(body.events);
    setNext(body.nextCursor);
  }

  function select(event: FormEvent) {
    event.preventDefault();
    const number = Number(issue);
    const name = repository.trim().toLowerCase();
    if (!/^[a-z0-9._-]{1,100}\/[a-z0-9._-]{1,100}$/.test(name) || !Number.isSafeInteger(number) || number < 1) {
      setFormError('Enter an owner/repo and a positive issue number.');
      return;
    }
    setFormError('');
    setCursors([]);
    setEvents([]);
    setNext(null);
    pageRequest.current++;
    dispatch({ type: 'select', selection: { repository: name, issue: number } });
  }

  function cutoff(event: FormEvent) {
    event.preventDefault();
    if (!state.selection) return;
    setCursors([]);
    const millis = asOf ? Date.parse(asOf + 'Z') : Number.NaN;
    dispatch({
      type: 'cutoff',
      asOf: Number.isFinite(millis) ? new Date(millis).toISOString() : '',
      asOfEvent: asOfEvent.trim(),
    });
  }

  function clear() {
    setRepository('');
    setIssue('');
    setAsOf('');
    setAsOfEvent('');
    setCursors([]);
    setEvents([]);
    setNext(null);
    pageRequest.current++;
    dispatch({ type: 'clear' });
  }

  const answer = state.answer;
  return (
    <section className="panel audit-replay" aria-labelledby="audit-replay-title">
      <header>
        <h2 id="audit-replay-title">Ticket replay</h2>
        <p className="panel-subtitle">
          Read-only: the recorded events of one ticket and the state they show. Nothing is restored or sent.
        </p>
      </header>
      <form onSubmit={select} className="audit-replay-form">
        <label>
          Repository <input value={repository} onChange={(event) => setRepository(event.target.value)} />
        </label>{' '}
        <label>
          Issue <input value={issue} inputMode="numeric" onChange={(event) => setIssue(event.target.value)} />
        </label>{' '}
        <button type="submit">Show</button>{' '}
        <button type="button" onClick={clear}>
          Clear
        </button>
        {formError && <p className="table-muted">{formError}</p>}
      </form>
      {state.selection && (
        <form onSubmit={cutoff} className="audit-replay-form">
          <label>
            State as of (UTC){' '}
            <input type="datetime-local" value={asOf} onChange={(event) => setAsOf(event.target.value)} />
          </label>{' '}
          <label>
            or as of event <input value={asOfEvent} onChange={(event) => setAsOfEvent(event.target.value)} />
          </label>{' '}
          <button type="submit">Replay</button>
        </form>
      )}
      {state.denied && (
        <p className="table-muted">The audit is closed to this session: it needs the status token. Nothing is shown.</p>
      )}
      {state.failed && <p className="table-muted">The replay could not be read. Try again.</p>}
      {state.loading && <p className="table-muted">Reading the ticket…</p>}
      {answer && answer.kind === 'not_found' && <p className="table-muted">No recorded history for this ticket.</p>}
      {answer && answer.kind === 'replay' && (
        <>
          <p>
            Status <strong>{answer.state.status}</strong> at sequence {answer.state.asOfSequence}
            {answer.state.holdActive ? ', hold active' : ''}
            {answer.state.merged ? ', merged' : ''}
            {answer.state.reverted ? ', reverted' : ''}.
          </p>
          {completenessNotes(answer).map((note) => (
            <p key={note} className="table-muted">
              {note}
            </p>
          ))}
        </>
      )}
      {state.selection && events.length > 0 && (
        <ol className="audit-replay-events">
          {events.map((event) => (
            <li key={event.eventId}>
              <span className="table-muted">#{event.sequence}</span> {event.occurredAt} · {event.type} · {event.outcome}{' '}
              · {event.reasonCode} · {event.actor}
            </li>
          ))}
        </ol>
      )}
      {state.selection && (cursors.length > 0 || next) && (
        <nav aria-label="Timeline pages">
          <button
            type="button"
            disabled={cursors.length === 0}
            onClick={() => setCursors((value) => value.slice(0, -1))}
          >
            Previous
          </button>{' '}
          <button type="button" disabled={!next} onClick={() => next && setCursors((value) => [...value, next])}>
            Next
          </button>
        </nav>
      )}
    </section>
  );
}

// One read of a status route: the answer and its class, never the request's credentials.
async function read(
  url: string,
  signal?: AbortSignal,
): Promise<{ status: 'ok'; body: unknown } | { status: 'denied' } | { status: 'missing' } | { status: 'failed' }> {
  try {
    const response = await fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json' }, signal });
    if (response.status === 401 || response.status === 403) return { status: 'denied' };
    if (response.status === 404) return { status: 'missing' };
    if (!response.ok) return { status: 'failed' };
    return { status: 'ok', body: await response.json() };
  } catch {
    return { status: 'failed' };
  }
}
