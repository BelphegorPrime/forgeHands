import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { type TestContext, test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { createApp } from '../src/server/app.ts';
import { statusSessionCookie } from '../src/server/auth.ts';
import { DeliveryStore } from '../src/store/deliveries.ts';
import type { Fetch } from '../src/types.ts';
import { buildQueue, ctx, env, quiet } from './helpers/direct.ts';

const controlToken = 'queue-control-test-bearer';
const statusToken = 'queue-status-test-bearer';
const credential = 'forge-service-fixture-token';
const enrollment = {
  ALLOWED_REPOS: 'o/a,o/b',
  ALLOWED_SENDERS: 'marcel',
  HUMAN_LOGIN: 'marcel',
  STATUS_TOKEN: statusToken,
  CONTROL_TOKEN: controlToken,
  PRIORITY_LABELS: '{"prio:high":50,"prio:low":-10}',
  PRIORITY_CONTROL_LOGIN: 'priority-bot',
  PRIORITY_CONTROL_FORGE_TOKEN: credential,
};
const permitted = { authorization: 'Bearer ' + controlToken };
const protectedLabel = { id: 1, name: 'ai:ready' };
const high = { id: 60, name: 'prio:high' };
const low = { id: 61, name: 'prio:low' };

async function serve(t: TestContext, config: NodeJS.ProcessEnv = {}) {
  const { dispatcher, jobs } = await buildQueue({ ...enrollment, ...config }, [
    ['o/a', 1],
    ['o/b', 1],
  ]);
  const states = {
    labels: [protectedLabel],
    actor: 'priority-bot',
    issue: 1,
    issueState: 'open',
    pull: false,
    lostWrite: false,
    sameIdentity: false,
    inventory: [high, low, protectedLabel],
    writes: [] as { path: string; method: string; body: Record<string, unknown> | null }[],
  };
  const wire: Fetch = async (target, request) => {
    const url = new URL(String(target));
    assert.equal(url.origin, 'https://forge.example');
    const authentication = new Headers(request?.headers).get('authorization');
    if (url.pathname === '/api/v1/user' && authentication === 'token tok-secret-value')
      return Response.json({ login: states.sameIdentity ? states.actor : 'worker-fixture' });
    assert.equal(new Headers(request?.headers).get('authorization'), 'token ' + credential);
    const method = request?.method ?? 'GET';
    if (method === 'GET') {
      if (url.pathname === '/api/v1/user') return Response.json({ login: states.actor });
      if (url.pathname === '/api/v1/repos/o/a/issues/1')
        return Response.json({
          number: states.issue,
          state: states.issueState,
          labels: states.labels,
          ...(states.pull ? { pull_request: {} } : {}),
        });
      if (url.pathname === '/api/v1/repos/o/a/labels') return Response.json(states.inventory);
      assert.fail('Unexpected GET ' + url.pathname);
    }
    assert.ok(url.pathname.startsWith('/api/v1/repos/o/a/issues/1/'));
    const path = url.pathname.slice('/api/v1/repos/o/a/issues/1/'.length);
    const body = request?.body ? JSON.parse(String(request.body)) : null;
    states.writes.push({ path, method, body });
    if (path === 'comments' && method === 'POST') return Response.json({ id: 12 }, { status: 201 });
    if (path === 'labels' && method === 'POST') {
      const selected = states.inventory.find((candidate) => body.labels[0] === candidate.id);
      if (!selected) assert.fail();
      states.labels.push(selected);
      if (states.lostWrite) throw Error('fixture stopped after forge write');
      return Response.json(states.labels);
    }
    if (path.startsWith('labels/') && method === 'DELETE') {
      states.labels = states.labels.filter((entry) => entry.id !== Number(path.split('/')[1]));
      return new Response(null, { status: 204 });
    }
    assert.fail('Unexpected ' + method + ' ' + path);
  };
  const settings = dispatcher.config;
  const server = createApp(settings, new DeliveryStore(settings.dataFile), wire, quiet, dispatcher);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise<void>((ok) => server.close(() => ok())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const self = 'http://127.0.0.1:' + address.port;
  const endpoint = self + '/api/control/priority';
  const get = (headers?: RequestInit['headers']) => fetch(endpoint, { headers });
  const post = (change: Record<string, unknown> = {}, headers: Record<string, string> = permitted) =>
    fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ repository: 'O/A', issue: 1, action: 'raise', reason: 'Release window', ...change }),
    });
  const echo = (issue: number) => {
    const body = JSON.stringify({
      action: 'label_updated',
      repository: { full_name: 'o/a' },
      issue: { number: issue, state: 'open', labels: [protectedLabel, high] },
      sender: { login: 'priority-bot' },
    });
    return fetch(self + '/webhooks/forgejo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-event': 'issues',
        'x-gitea-delivery': 'priority-echo',
        'x-forgejo-signature': createHmac('sha256', settings.forgejoSecret).update(body).digest('hex'),
      },
      body,
    });
  };
  return { get, post, echo, states, jobs };
}

test('operator priority writes need their own Forgejo identity, bearer and explicit allowed senders', () => {
  for (const extra of [
    { ALLOWED_SENDERS: '' },
    { ALLOWED_SENDERS: 'marcel,priority-bot' },
    { PRIORITY_CONTROL_LOGIN: 'marcel' },
    { PRIORITY_CONTROL_FORGE_TOKEN: controlToken },
    { AGENT_SECRETS: 'PRIORITY_CONTROL_FORGE_TOKEN' },
  ])
    assert.throws(() => loadConfig(env({ ...enrollment, ...extra })), /dedicated Forgejo identity/);
});

test('authorization and scope fail closed without contacting the forge', async (t) => {
  const { get, post, states } = await serve(t);
  for (const headers of [{}, { authorization: 'Bearer ' + statusToken }, { cookie: statusSessionCookie(statusToken) }])
    assert.equal((await get(headers)).status, 401);
  assert.equal((await get(permitted)).status, 200);
  assert.equal((await post({ repository: 'outside/repo' })).status, 400);
  assert.equal((await post({ issue: 55 })).status, 404);
  assert.equal((await post({ action: 'enqueue', route: 'ai:ready' })).status, 400);
  assert.equal((await post({ reason: controlToken })).status, 400);
  states.sameIdentity = true;
  assert.equal((await post()).status, 409);
  assert.deepEqual(states.writes, []);
  assert.deepEqual(ctx.calls, []);
});

test('disabled and overlapping trigger-label settings grant no priority write capability', async (t) => {
  const disabled = await serve(t, { PRIORITY_CONTROL_LOGIN: '', PRIORITY_CONTROL_FORGE_TOKEN: '' });
  assert.equal((await disabled.get(permitted)).status, 404);
  const overlap = await serve(t, { PRIORITY_LABELS: '{"ai:ready":50}' });
  assert.equal((await overlap.get(permitted)).status, 404);
  assert.deepEqual(overlap.states.writes, []);
});

test('operator raises, lowers and resets only the provisioned labels; signed echoes never admit work', async (t) => {
  const { post, echo, states, jobs } = await serve(t);
  const requested = await post();
  assert.equal(requested.status, 200);
  assert.deepEqual(await requested.json(), { result: 'applied', label: high.name });
  assert.deepEqual(states.labels, [protectedLabel, high]);
  assert.match(String(states.writes[0].body?.body), /Release window/);
  assert.deepEqual(
    states.writes.map(({ path, method }) => [path, method]),
    [
      ['comments', 'POST'],
      ['labels', 'POST'],
    ],
  );
  assert.equal(jobs.prioritySetters.get('o/a#1')?.[high.name], '@control');
  assert.deepEqual(await (await post()).json(), { result: 'unchanged', label: high.name });
  assert.equal(states.writes.length, 2);

  const incoming = await echo(99);
  assert.equal(incoming.status, 202);
  assert.deepEqual(await incoming.json(), { status: 'ignored' });
  assert.equal(
    jobs.list().some((job) => job.event.issue.number === 99),
    false,
  );
  assert.equal(jobs.getLabels('o/a#99'), null);
  const original = await echo(1);
  assert.equal(original.status, 202);
  assert.equal(jobs.prioritySetters.get('o/a#1')?.[high.name], '@control');

  assert.deepEqual(await (await post({ action: 'lower' })).json(), { result: 'applied', label: low.name });
  assert.deepEqual(states.labels, [protectedLabel, low]);
  assert.equal(jobs.prioritySetters.get('o/a#1')?.[high.name], undefined);
  assert.equal(jobs.prioritySetters.get('o/a#1')?.[low.name], '@control');
  assert.deepEqual(await (await post({ action: 'reset' })).json(), { result: 'applied', label: null });
  assert.deepEqual(states.labels, [protectedLabel]);
  assert.equal(jobs.prioritySetters.get('o/a#1'), undefined);
  assert.deepEqual(ctx.calls, []);
});

test('fails closed for missing labels, non-issues, dry mode, and an unclear Forgejo write', async (t) => {
  const dry = await serve(t, { DRY_RUN: '1' });
  assert.deepEqual(await (await dry.post()).json(), { result: 'dry_run', label: high.name });
  assert.deepEqual(dry.states.writes, []);
  const { post, states, jobs } = await serve(t);
  states.pull = true;
  assert.equal((await post()).status, 404);
  states.pull = false;
  states.inventory = [low];
  assert.equal((await post()).status, 409);
  assert.deepEqual(states.writes, []);
  states.inventory = [low, high];
  states.lostWrite = true;
  assert.equal((await post()).status, 502);
  assert.deepEqual(states.labels, [protectedLabel, high]);
  assert.equal(jobs.prioritySetters.get('o/a#1')?.[high.name], undefined);
  assert.equal((await post()).status, 409);
  assert.equal(states.writes.length, 2, 'never repeats an ambiguous label write');
});
