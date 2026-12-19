import { useEffect, useReducer } from 'react';
import {
  answerCommand,
  currentnessOf,
  INBOX_LIMIT,
  type InboxState,
  inboxQuery,
  initialInbox,
  reduceInbox,
  safeHref,
} from '../lib/decision-inbox.ts';
import type { DecisionInboxSnapshot, DecisionItem, DecisionPage } from '../types.ts';
import { ForgeLink } from './forge-link.tsx';

// The decision inbox: pending and history pages of the typed decisions, read from /api/decisions (same origin, the status session). It shows
// what each option does and how current the record is, and it never answers a decision: an answer is a comment of the operator on the issue.
// No token is asked for or stored here. Every value from the server is React text, so nothing in it is markup.
export function DecisionInboxPanel({
  snapshot,
  repositories,
}: {
  snapshot: DecisionInboxSnapshot | undefined;
  repositories: string[];
}) {
  const enabled = snapshot?.enabled === true;
  const [state, dispatch] = useReducer(reduceInbox, undefined, () => initialInbox());
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const request = state.request;
    fetch(inboxQuery(state), {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) throw new Error('status ' + response.status);
        return (await response.json()) as DecisionPage;
      })
      .then((data) => dispatch({ type: 'loaded', request, data }))
      .catch(() => {
        if (!controller.signal.aborted) dispatch({ type: 'failed', request });
      });
    return () => controller.abort();
    // The request counter changes with every view, filter or page change, so it alone starts a read.
  }, [enabled, state.request]);
  if (!enabled || !snapshot) return null;
  const shown = visiblePage(state, snapshot);
  const pages = shown ? Math.max(1, Math.ceil(shown.total / INBOX_LIMIT)) : 1;
  return (
    <section className="panel decision-inbox" id="decisions" aria-labelledby="decision-inbox-title">
      <header className="decision-inbox-header">
        <h2 id="decision-inbox-title">Decision inbox</h2>
        <p className="panel-subtitle">
          Human decisions recorded for hand-backs. {snapshot.pending_count} waiting
          {snapshot.pending_count ? `, the oldest for ${ageText(snapshot.oldest_pending_age_seconds)}` : ''}.
        </p>
        <div className="decision-inbox-tabs" role="group" aria-label="View">
          {(['pending', 'history'] as const).map((view) => (
            <button
              key={view}
              type="button"
              aria-pressed={state.view === view}
              onClick={() => dispatch({ type: 'view', view })}
            >
              {view === 'pending' ? 'Pending' : 'History'}
            </button>
          ))}
        </div>
        <label>
          Repository{' '}
          <select
            value={state.repository}
            onChange={(event) => dispatch({ type: 'repository', repository: event.target.value })}
          >
            <option value="">All</option>
            {repositories.map((repository) => (
              <option key={repository} value={repository}>
                {repository}
              </option>
            ))}
          </select>
        </label>
        <label>
          Kind{' '}
          <select value={state.kind} onChange={(event) => dispatch({ type: 'kind', kind: event.target.value })}>
            <option value="">All</option>
            <option value="retry_handback">Retry after hand-back</option>
            <option value="legacy_handback">Hand-back waiting for a human</option>
            <option value="native_gate">Blocked pull request</option>
          </select>
        </label>
      </header>
      {state.loading && !shown && <p className="table-muted">Loading decisions…</p>}
      {state.failed && (
        <p className="table-muted">
          The decisions could not be read.{' '}
          <button type="button" onClick={() => dispatch({ type: 'page', page: state.page })}>
            Try again
          </button>
        </p>
      )}
      {shown && shown.items.length === 0 && !state.loading && <p className="table-muted">No decisions in this view.</p>}
      {shown?.items.map((item) => (
        <DecisionCard key={item.id} item={item} />
      ))}
      {shown && shown.total > INBOX_LIMIT && (
        <nav className="decision-inbox-pages" aria-label="Pages">
          <button
            type="button"
            disabled={state.page <= 1}
            onClick={() => dispatch({ type: 'page', page: state.page - 1 })}
          >
            Previous
          </button>
          <span className="table-muted">
            Page {state.page} of {pages}
          </span>
          <button
            type="button"
            disabled={state.page >= pages}
            onClick={() => dispatch({ type: 'page', page: state.page + 1 })}
          >
            Next
          </button>
        </nav>
      )}
    </section>
  );
}

// The first page the dashboard already has (from the snapshot) is shown until the first read answers; a filter or page change waits for its read.
function visiblePage(state: InboxState, snapshot: DecisionInboxSnapshot): DecisionPage | null {
  if (state.data) return state.data;
  if (state.request === 0 && state.view === 'pending')
    return { items: snapshot.items, page: 1, limit: INBOX_LIMIT, total: snapshot.pending_count };
  return null;
}

function ageText(seconds: number): string {
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  if (seconds < 172800) return `${Math.floor(seconds / 3600)} h`;
  return `${Math.floor(seconds / 86400)} days`;
}

function DecisionCard({ item }: { item: DecisionItem }) {
  const currentness = currentnessOf(item);
  const open = item.status === 'pending' || item.status === 'deferred';
  return (
    <article className="decision-item">
      <header>
        <strong>{item.id}</strong> <span className="table-muted">v{item.version}</span>{' '}
        <span className="decision-status">{item.status}</span>
      </header>
      <p>
        {item.repository} · <ForgeLink href={safeHref(item.issue_url)}>#{item.issue}</ForgeLink>
        {item.pr !== null && (
          <>
            {' '}
            · <ForgeLink href={safeHref(item.pr_url)}>pull request #{item.pr}</ForgeLink>
          </>
        )}
      </p>
      <p className="table-muted">
        Scope {item.scope} · reason {item.reason} · risk {item.risk ?? 'none'} · provenance {item.provenance}
      </p>
      <p className="table-muted">
        {currentness === 'expired' && 'Expired: no option was applied.'}
        {currentness === 'stale' && 'Marked stale: check the ticket before any answer.'}
        {currentness === 'recorded' &&
          item.expiresAt === null &&
          'Waiting for the human on the forge. No window and no option here.'}
        {currentness === 'recorded' &&
          item.expiresAt !== null &&
          `Recorded; expires ${item.expiresAt}. This view does not re-check the branch head.`}
        {currentness === 'closed' && `Answered as ${item.status}.`}
      </p>
      <ul>
        {item.options.map((option) => (
          <li key={option.id}>
            <strong>{option.label}</strong>
            {option.id === item.recommendation && <span className="table-muted"> (recommended)</span>}:{' '}
            {option.consequence}
          </li>
        ))}
      </ul>
      {item.evidence.length > 0 && (
        <p className="table-muted">
          Evidence:{' '}
          {item.evidence
            .map((ref) => `${ref.type} ${ref.id}${ref.sha ? ` @ ${ref.sha.slice(0, 12)}` : ''}`)
            .join(' · ')}
        </p>
      )}
      {open && item.resolvable ? (
        <p>
          To answer, comment on the issue as the operator: <code>{answerCommand(item)}</code>. Nothing is sent from this
          page.
        </p>
      ) : (
        <p className="table-muted">Read-only here. Answer on the forge, or the decision has ended.</p>
      )}
    </article>
  );
}
