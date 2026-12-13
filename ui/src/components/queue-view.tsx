import { useEffect, useRef, useState } from 'react';
import type { QueueEntry, QueueView as QueueSnapshot } from '../../../src/types/queue.ts';
import { type PrioritySession, QueuePriorityButtons, QueuePriorityUnlock } from './queue-priority.tsx';
import { Card, CardContent, CardHeader, CardTitle } from './ui/card.tsx';

export function queueRepository(hash: string) {
  return new URLSearchParams(hash.split('?')[1]).get('repository') ?? '';
}

type Operator = {
  session: PrioritySession;
  repository: string;
  onRefresh: () => void;
  onLock: () => void;
};
function QueueGroup({
  title,
  entries,
  ordered,
  operator,
}: {
  title: string;
  entries: QueueEntry[];
  ordered?: boolean;
  operator?: Operator;
}) {
  const Rows = ordered ? 'ol' : 'ul';
  // The list position changes when an operator reprioritizes a ticket. Keep the row mounted
  // so its confirmation and focus survive the refresh; only suffix actual duplicate identities.
  const occurrences = new Map<string, number>();
  const rows = entries.map((entry) => {
    const identity = entry.issue + ':' + entry.kind + ':' + entry.queued_since;
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    return { entry, key: identity + ':' + occurrence };
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          {title} ({entries.length})
        </CardTitle>
      </CardHeader>
      <CardContent>
        {!entries.length ? (
          <p>None.</p>
        ) : (
          <Rows className={'space-y-3 break-words ' + (ordered ? 'list-decimal pl-5' : '')}>
            {rows.map(({ entry, key }) => (
              <li key={key}>
                {entry.url ? (
                  <a href={entry.url} className="font-medium underline">
                    #{entry.issue} {entry.title}
                  </a>
                ) : (
                  <strong>
                    #{entry.issue} {entry.title}
                  </strong>
                )}
                <p>
                  {entry.kind} · Priority {entry.priority}
                  {entry.priority_source ? ' (' + entry.priority_source + ')' : ''} · Root #{entry.root}
                </p>
                <p>
                  Queued <time dateTime={entry.queued_since}>{new Date(entry.queued_since).toLocaleString()}</time>
                </p>
                {entry.reason && <p>{entry.reason}</p>}
                {operator && entry.kind === 'issue' && entry.issue > 0 && (
                  <QueuePriorityButtons {...operator} issue={entry.issue} />
                )}
              </li>
            ))}
          </Rows>
        )}
      </CardContent>
    </Card>
  );
}

export function QueuePanel({ repositories, generated }: { repositories: string[]; generated: string | undefined }) {
  const [session, setSession] = useState<PrioritySession | null>(null);
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState(() => queueRepository(location.hash));
  const [data, setData] = useState<QueueSnapshot | null>(null);
  const [error, setError] = useState<{ repository: string; message: string } | null>(null);
  const active = repositories.includes(selected) ? selected : (repositories[0] ?? '');
  const pending = useRef<{ repository: string; controller: AbortController } | null>(null);

  useEffect(() => {
    const sync = () => setSelected(queueRepository(location.hash));
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);

  useEffect(() => {
    return () => {
      pending.current?.controller.abort();
      pending.current = null;
    };
  }, [active]);

  // Existing authenticated dashboard WebSocket ticks refresh only the selected repo over the same read API.
  useEffect(() => {
    if (!active || pending.current?.repository === active) return;
    const controller = new AbortController();
    pending.current = { repository: active, controller };
    const load = async () => {
      try {
        const response = await fetch('/api/queue?' + new URLSearchParams({ repository: active }), {
          credentials: 'same-origin',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
          headers: { accept: 'application/json' },
        });
        if (!response.ok)
          throw new Error(response.status === 401 ? 'Authentication required.' : 'Queue data is unavailable.');
        const snapshot = (await response.json()) as QueueSnapshot;
        if (
          snapshot.repository !== active ||
          !Array.isArray(snapshot.running) ||
          !Array.isArray(snapshot.startable) ||
          !Array.isArray(snapshot.waiting)
        )
          throw new Error('Queue data is unreadable.');
        if (!controller.signal.aborted) {
          setData(snapshot);
          setError(null);
        }
      } catch (cause) {
        if (!controller.signal.aborted)
          setError({
            repository: active,
            message: cause instanceof Error ? cause.message : 'Queue data is unavailable.',
          });
      } finally {
        if (pending.current?.controller === controller) pending.current = null;
      }
    };
    void load();
  }, [active, generated, reload]);

  const view = data?.repository === active ? data : null;
  const operator = session
    ? { session, repository: active, onRefresh: () => setReload((value) => value + 1), onLock: () => setSession(null) }
    : undefined;
  return (
    <section className="space-y-4" aria-label="Repository queue">
      <label className="project-filter">
        <span>Repository</span>
        <select
          value={active}
          aria-label="Queue repository"
          disabled={!repositories.length}
          onChange={(event) => {
            const repository = event.currentTarget.value;
            setSelected(repository);
            location.hash = '/queue?' + new URLSearchParams({ repository });
          }}
        >
          {!repositories.length && <option value="">No repositories available</option>}
          {repositories.map((repository) => (
            <option key={repository} value={repository}>
              {repository}
            </option>
          ))}
        </select>
      </label>
      <p>
        Startable order is a snapshot for this repository. Availability and dependency checks are re-evaluated at
        dispatch.
      </p>
      <QueuePriorityUnlock session={session} onSession={setSession} />
      {error?.repository === active ? (
        <p role="alert">{error.message}</p>
      ) : active && !view ? (
        <p role="status">Loading queue…</p>
      ) : null}
      {view && !(error?.repository === active) && (
        <div className="grid gap-4 lg:grid-cols-3">
          <QueueGroup key={active + ':running'} title="Running" entries={view.running} operator={operator} />
          <QueueGroup
            key={active + ':startable'}
            title="Startable"
            entries={view.startable}
            ordered
            operator={operator}
          />
          <QueueGroup key={active + ':waiting'} title="Waiting" entries={view.waiting} operator={operator} />
        </div>
      )}
    </section>
  );
}
