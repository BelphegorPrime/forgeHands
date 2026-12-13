import { type FormEvent, useEffect, useState } from 'react';
import {
  controlRequest,
  controlSessionKey,
  parseTierOverrides,
  type ScopeAction,
  type ScopeKind,
  scopeBody,
} from '../lib/control-client.ts';
import type { DashboardStatus } from '../types.ts';
import { Button } from './ui/button.tsx';
import { Card, CardContent, CardHeader, CardTitle } from './ui/card.tsx';

const responseText = {
  ok: 'Control change saved.',
  unauthorized: 'Control token not accepted. Unlock again.',
  disabled: 'Control is disabled on this server.',
  invalid: 'Check the reason, scope or limits. Nothing was saved.',
  failed: 'Could not confirm the change. Check the current state before trying again.',
} as const;

export function ControlPanel({ control }: { control: NonNullable<DashboardStatus['control']> }) {
  const available = Boolean(control.runtime_limits);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [scope, setScope] = useState<ScopeKind>('global');

  useEffect(() => {
    if (!available) return;
    let active = true;
    try {
      const sessionToken = sessionStorage.getItem(controlSessionKey);
      if (sessionToken) {
        setBusy(true);
        void controlRequest(sessionToken, { kind: 'verify' }).then((result) => {
          if (!active) return;
          setBusy(false);
          if (result === 'ok') setToken(sessionToken);
          else if (result === 'unauthorized' || result === 'disabled') {
            try {
              sessionStorage.removeItem(controlSessionKey);
            } catch {
              /* No persistent fallback. */
            }
          }
        });
      }
    } catch {
      /* Private browsing can disable session storage. */
    }
    return () => {
      active = false;
    };
  }, [available]);

  const lock = () => {
    setToken('');
    try {
      sessionStorage.removeItem(controlSessionKey);
    } catch {
      /* Session-only memory is still cleared. */
    }
  };

  const unlock = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const value = String(new FormData(event.currentTarget).get('token') ?? '');
    event.currentTarget.reset();
    setBusy(true);
    const result = await controlRequest(value, { kind: 'verify' });
    setBusy(false);
    if (result === 'ok') {
      setToken(value);
      try {
        sessionStorage.setItem(controlSessionKey, value);
      } catch {
        /* Keep it in memory only. */
      }
      setMessage('');
    } else {
      lock();
      setMessage(responseText[result]);
    }
  };

  const send = async (call: Parameters<typeof controlRequest>[1]) => {
    if (!token || busy) return;
    setBusy(true);
    const result = await controlRequest(token, call);
    setBusy(false);
    if (result === 'unauthorized' || result === 'disabled') lock();
    setMessage(responseText[result]);
  };

  const changeScope = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
    if (!['drain', 'pause', 'resume'].includes(action ?? '')) return;
    const body = scopeBody({
      reason: String(data.get('reason') ?? ''),
      selector: String(data.get('selector') ?? ''),
      scope,
    });
    if (body) void send({ kind: 'scope', action: action as ScopeAction, body });
    else setMessage(responseText.invalid);
  };

  const changeLimits = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const reason = String(data.get('reason') ?? '').trim();
    if (!reason) {
      setMessage(responseText.invalid);
      return;
    }
    const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
    if (action === 'clear') {
      void send({ kind: 'clear', body: { reason } });
      return;
    }
    if (action !== 'set') return;
    const tiers = parseTierOverrides(String(data.get('tiers') ?? ''));
    if (!tiers) {
      setMessage(responseText.invalid);
      return;
    }
    const onlyNumber = (name: string) => {
      const value = data.get(name);
      return value ? Number(value) : undefined;
    };
    void send({
      kind: 'set',
      body: {
        reason,
        expires_in_minutes: onlyNumber('expires'),
        max_concurrent: onlyNumber('concurrent'),
        max_runs_per_hour: onlyNumber('hourly'),
        max_concurrent_per_tier: Object.keys(tiers).length ? tiers : undefined,
      },
    });
  };

  return (
    <Card className="panel" id="dispatch-controls">
      <CardHeader>
        <CardTitle>Dispatch controls</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <ul className="space-y-1">
          {control.scopes.map((entry) => (
            <li key={entry.scope}>
              <strong>
                {entry.scope}: {entry.state}
              </strong>{' '}
              · {entry.active_runs} active
              {entry.since && <> · since {entry.since}</>}
              {entry.actor && <> · {entry.actor}</>}
              {entry.reason && <> · {entry.reason}</>}
            </li>
          ))}
        </ul>
        {control.runtime_limits && (
          <p>
            Running slots: {control.runtime_limits.effective.max_concurrent} (configured{' '}
            {control.runtime_limits.configured.max_concurrent}). Starts per hour:{' '}
            {control.runtime_limits.effective.max_runs_per_hour} (configured{' '}
            {control.runtime_limits.configured.max_runs_per_hour}). Default tier cap:{' '}
            {control.runtime_limits.configured.max_concurrent_per_tier}.
            {Object.entries(control.runtime_limits.effective.max_concurrent_per_tier).map(([tier, limit]) => (
              <span key={tier}>
                {' '}
                {tier}: {limit}.
              </span>
            ))}
            {control.runtime_limits.expires_at && <> Override expires {control.runtime_limits.expires_at}.</>}
          </p>
        )}
        {control.runtime_limits?.last_change && (
          <p>
            Last limits change: {control.runtime_limits.last_change.action}
            {' · '}
            {new Date(control.runtime_limits.last_change.at).toISOString()}
            {' · '}
            {control.runtime_limits.last_change.actor}
            {' · '}
            {control.runtime_limits.last_change.reason}
          </p>
        )}
        {available && !token && (
          <form method="post" className="flex flex-wrap items-end gap-3" onSubmit={(event) => void unlock(event)}>
            <label>
              Control token{' '}
              <input
                name="token"
                type="password"
                required
                minLength={16}
                maxLength={512}
                autoComplete="off"
                className="rounded border px-2 py-1"
              />
            </label>
            <Button type="submit" disabled={busy}>
              Unlock controls
            </Button>
          </form>
        )}
        {available && token && (
          <>
            <Button variant="outline" type="button" disabled={busy} onClick={lock}>
              Lock controls
            </Button>
            <form method="post" onSubmit={changeScope} aria-label="Change dispatch scope">
              <fieldset disabled={busy} className="flex flex-wrap items-end gap-3">
                <label>
                  Scope{' '}
                  <select
                    className="rounded border px-2 py-1"
                    value={scope}
                    onChange={(event) => setScope(event.target.value as ScopeKind)}
                  >
                    <option value="global">Global</option>
                    <option value="repository">Repository</option>
                    <option value="route">Route</option>
                  </select>
                </label>
                {scope !== 'global' && (
                  <label>
                    {scope === 'repository' ? 'Repository (owner/repo)' : 'Exact route label'}{' '}
                    <input name="selector" required className="rounded border px-2 py-1" />
                  </label>
                )}
                <label>
                  Reason <input name="reason" required maxLength={500} className="rounded border px-2 py-1" />
                </label>
                <Button type="submit" value="drain">
                  Drain
                </Button>
                <Button type="submit" value="pause" variant="outline">
                  Pause
                </Button>
                <Button type="submit" value="resume" variant="outline">
                  Resume
                </Button>
              </fieldset>
            </form>
            <form method="post" onSubmit={changeLimits} aria-label="Change temporary limits">
              <fieldset disabled={busy} className="flex flex-wrap items-end gap-3">
                <label>
                  Concurrent starts{' '}
                  <input name="concurrent" type="number" min={1} max={100} className="rounded border px-2 py-1" />
                </label>
                <label>
                  Starts/hour{' '}
                  <input name="hourly" type="number" min={1} max={10000} className="rounded border px-2 py-1" />
                </label>
                <label>
                  Tier caps (tier=limit, one per line){' '}
                  <textarea name="tiers" rows={2} className="block rounded border px-2 py-1" />
                </label>
                <label>
                  Expires in minutes{' '}
                  <input name="expires" type="number" min={1} max={10080} className="rounded border px-2 py-1" />
                </label>
                <label>
                  Reason <input name="reason" required maxLength={500} className="rounded border px-2 py-1" />
                </label>
                <Button type="submit" value="set">
                  Apply temporary limits
                </Button>
                <Button type="submit" value="clear" formNoValidate variant="outline">
                  Restore configured limits
                </Button>
              </fieldset>
            </form>
          </>
        )}
        {message && <p role="status">{message}</p>}
      </CardContent>
    </Card>
  );
}
