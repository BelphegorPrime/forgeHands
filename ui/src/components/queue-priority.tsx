import { type FormEvent, useEffect, useState } from 'react';
import { Button } from './ui/button.tsx';

export type PriorityAction = 'raise' | 'lower' | 'reset';
export type PrioritySession = { token: string; actions: PriorityAction[] };
const endpoint = '/api/control/priority';
const defaultError = 'Priority change could not be verified. Check the ticket before trying again.';

export function QueuePriorityUnlock({
  onSession,
  session,
}: {
  onSession: (value: PrioritySession | null) => void;
  session: PrioritySession | null;
}) {
  const [present, setPresent] = useState(false);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void fetch(endpoint, { credentials: 'same-origin', signal: controller.signal }).then(
      (res) => {
        if (!controller.signal.aborted) setPresent(res.status === 401);
      },
      () => undefined,
    );
    return () => controller.abort();
  }, []);
  const unlock = async (event: FormEvent) => {
    event.preventDefault();
    const token = value.trim();
    if (!token || busy) return;
    setBusy(true);
    try {
      const response = await fetch(endpoint, {
        credentials: 'same-origin',
        headers: { authorization: 'Bearer ' + token },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) {
        setError(response.status === 401 ? 'Control token was not accepted.' : 'Priority controls are unavailable.');
        return;
      }
      const result = (await response.json()) as Partial<Record<PriorityAction, boolean>>;
      const actions = (['raise', 'lower', 'reset'] as const).filter((kind) => result[kind] === true);
      if (!actions.length) {
        setError('Priority controls are unavailable.');
        return;
      }
      // The credential stays in React state for this view; never put it in a URL or browser storage.
      onSession({ token, actions });
      setValue('');
      setError('');
    } catch {
      setError('Priority controls are unavailable.');
    } finally {
      setBusy(false);
    }
  };

  if (session)
    return (
      <Button variant="outline" type="button" onClick={() => onSession(null)}>
        Lock priority controls
      </Button>
    );
  if (!present) return null;
  return (
    <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => void unlock(event)}>
      <label className="flex flex-col">
        Control token
        <input
          type="password"
          autoComplete="off"
          className="rounded border px-2 py-1"
          value={value}
          onChange={(event) => setValue(event.currentTarget.value)}
        />
      </label>
      <Button variant="outline" disabled={busy || !value.trim()}>
        Unlock priority controls
      </Button>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

export function QueuePriorityButtons({
  session,
  repository,
  issue,
  onRefresh,
  onLock,
}: {
  session: PrioritySession;
  repository: string;
  issue: number;
  onRefresh: () => void;
  onLock: () => void;
}) {
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async (action: PriorityAction) => {
    if (!reason.trim() || busy) return;
    setBusy(true);
    setMessage('');
    // The target endpoint is deliberately fixed and the operator bearer never enters query parameters.
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { authorization: 'Bearer ' + session.token, 'content-type': 'application/json' },
        body: JSON.stringify({ repository, issue, action, reason }),
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 401) return onLock();
      if (!res.ok) {
        setMessage(defaultError);
        return;
      }
      const { result } = (await res.json()) as { result: string };
      setMessage(
        result === 'dry_run'
          ? 'Dry run: nothing changed.'
          : result === 'unchanged'
            ? 'Priority is unchanged.'
            : 'Priority updated.',
      );
      setReason('');
      onRefresh();
    } catch {
      setMessage(defaultError);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-1">
      <label className="flex flex-col">
        Reason for #{issue}
        <input
          className="rounded border px-2 py-1"
          value={reason}
          maxLength={500}
          onChange={(event) => setReason(event.currentTarget.value)}
        />
      </label>
      <div className="flex flex-wrap gap-1">
        {session.actions.map((action) => (
          <Button
            type="button"
            key={action}
            size="sm"
            variant="outline"
            disabled={!reason.trim() || busy}
            onClick={() => void send(action)}
            aria-label={action + ' priority for ticket #' + issue}
          >
            {action === 'raise' ? 'Raise' : action === 'lower' ? 'Lower' : 'Reset'}
          </Button>
        ))}
      </div>
      {message && <p role="status">{message}</p>}
    </div>
  );
}
