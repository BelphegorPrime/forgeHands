import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { applyControl } from '../src/agent/control.ts';
import { buildQueue } from '../src/agent/queue.ts';
import { createApp } from '../src/server/app.ts';
import { statusSessionCookie } from '../src/server/auth.ts';
import { DeliveryStore } from '../src/store/deliveries.ts';
import type { QueueView } from '../src/types/queue.ts';
import { ctx, quiet, buildQueue as setup, startOrder } from './helpers/direct.ts';

const repository = 'o/a';
const clock = () => Number(ctx.clock);
const statusToken = 'synthetic-queue-status';
const extra = {
  ALLOWED_REPOS: 'o/a,o/b',
  HUMAN_LOGIN: 'marcel',
  PRIORITY_LABELS: '{"prio:high":50}',
};
const tickets = [5, 11, 80, 90, 101, 200].map((n) => [repository, n]);

async function serve(t: TestContext, config: NodeJS.ProcessEnv, file: string) {
  const built = await setup(config, [...tickets, ['o/b', 1]], file);
  const c = built.dispatcher.config;
  const server = createApp(c, new DeliveryStore(c.dataFile), undefined, quiet, built.dispatcher);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => new Promise<void>((ok) => server.close(() => ok())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const get = (query = 'repository=o%2Fa', opts?: RequestInit) =>
    fetch('http://127.0.0.1:' + address.port + '/api/queue?' + query, opts);
  return { ...built, get };
}

test('GET /api/queue mirrors real one-repo starts, returns no private job internals, and never starts or writes', async (t) => {
  const { get, dispatcher, jobs } = await serve(t, { ...extra, ALLOWED_REPOS: repository }, 'queue-http.json');
  jobs.setLabels('o/a#90', ['ai:ready', 'prio:high']);
  jobs.setPrioritySetter('o/a#90', 'prio:high', 'marcel');
  jobs.setLabels('o/a#101', ['prio:high']);
  jobs.setPrioritySetter('o/a#101', 'prio:high', 'agent');
  const child = jobs
    .list('queued')
    .find((job) => job.event.issue.number === 80 && job.event.repository.full_name === repository)!;
  child.root = 2;
  child.event.issue.html_url = 'https://forge.example/o/a/issues/80?token=private-query#hidden-fragment';
  child.conversation_id = 'private-conversation';
  child.event.issue.body = 'private-ticket-body';
  const before = JSON.stringify([jobs.list(), jobs.meta]);
  const response = await get('repository=O%2FA');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const raw = await response.text();
  assert.doesNotMatch(raw, /private-|hidden-fragment|conversation_id|o\/b/);
  const view = JSON.parse(raw) as QueueView;
  assert.equal(view.repository, 'o/a');
  assert.deepEqual(
    view.startable.map((row) => row.issue),
    [90, 80, 5, 11, 101, 200],
  );
  assert.equal(view.startable[0].priority_source, 'prio:high');
  assert.equal(view.startable[1].root, 2);
  assert.equal(view.startable[4].priority_source, null);
  assert.deepEqual(view.running, []);
  assert.deepEqual(view.waiting, []);
  assert.equal(JSON.stringify([jobs.list(), jobs.meta]), before);
  assert.deepEqual(ctx.calls, []);
  assert.equal(jobs.noted('priority-ignored:o/a#101:prio:high:agent'), false);
  // Remove the out-of-scope fixture row before actually running this one-repository replay.
  const other = jobs.list('queued').find((job) => job.event.repository.full_name === 'o/b');
  if (other) jobs.remove(other.id);
  const starts = await startOrder(dispatcher, jobs, view.startable.length);
  assert.deepEqual(
    starts,
    view.startable.map((row) => repository + '#' + row.issue),
  );
});

test('queue scopes and authenticates like status, including cookie and no GET-to-POST fallthrough', async (t) => {
  const { get } = await serve(t, { ...extra, STATUS_TOKEN: statusToken }, 'queue-auth.json');
  assert.equal((await get()).status, 401);
  assert.equal((await get('repository=o/a&token=' + statusToken)).status, 401);
  const cookie = (await get(undefined, { headers: { authorization: 'Bearer ' + statusToken } })).headers.get(
    'set-cookie',
  );
  assert.ok(cookie);
  const auth = { headers: { cookie: statusSessionCookie(statusToken) } };
  assert.equal((await get(undefined, auth)).status, 200);
  const basic = { headers: { authorization: 'Basic ' + Buffer.from('operator:' + statusToken).toString('base64') } };
  assert.equal((await get(undefined, basic)).status, 200);
  for (const bad of ['', 'repository=', 'repository=o/a&repository=o/b']) {
    assert.equal((await get(bad, auth)).status, 400);
  }
  for (const bad of ['repository=owner/other', 'repository=../o/a']) {
    const res = await get(bad, auth);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'unknown_repository' });
  }
  assert.equal((await get(undefined, { ...auth, method: 'POST' })).status, 404);
});

test('queue shows recorded waits, retry and scheduler holds without making up a start position', async () => {
  const { dispatcher, jobs } = await setup(extra, tickets, 'queue-reasons.json');
  const [deps, files, retry, run, tier, live] = jobs.list('queued');
  Object.assign(deps, { status: 'waiting', waiting_for: [199, 300], waiting_for_local: [199] });
  Object.assign(files, { status: 'waiting', waiting_for_files: [8] });
  Object.assign(retry, { next_try: clock() + 1000 });
  Object.assign(run, { status: 'waiting', waiting_for_run: true });
  const start = () => buildQueue(dispatcher, repository, clock());
  assert.equal(start().waiting.find((row) => row.issue === deps.event.issue.number)?.reason, 'dependency #199');
  assert.equal(start().waiting.find((row) => row.issue === files.event.issue.number)?.reason, 'same files as #8');
  assert.equal(
    start().waiting.find((row) => row.issue === retry.event.issue.number)?.reason,
    'retry at ' + new Date(retry.next_try ?? 0).toISOString(),
  );
  assert.equal(
    start().waiting.find((row) => row.issue === run.event.issue.number)?.reason,
    'CI result kept, waiting for the running agent',
  );
  await applyControl(jobs, 'pause', { repository }, 'local test', clock());
  assert.equal(start().waiting.find((row) => row.issue === tier.event.issue.number)?.reason, 'paused by control API');
  await applyControl(jobs, 'resume', { repository }, 'local test', clock());
  dispatcher.scheduler.cooldowns.set('free', clock() + 100);
  assert.equal(start().waiting.find((row) => row.issue === tier.event.issue.number)?.reason, 'quota (free)');
  dispatcher.scheduler.cooldowns.clear();
  Object.assign(live, { status: 'running' });
  assert.equal(start().waiting.find((row) => row.issue === tier.event.issue.number)?.reason, 'global limit');
  assert.deepEqual(
    start().running.map((row) => row.issue),
    [live.event.issue.number],
  );
  assert.deepEqual(start().startable, []);
});

test('queue reports dry-run and release states without unsafe ticket URLs', async () => {
  const { dispatcher, jobs } = await setup(
    {
      ...extra,
      DRY_RUN: '1',
      DRY_RUN_REPOS: 'o/a',
      LABEL_ROUTES: JSON.stringify({
        'ai:ready': { profile: '11111111-1111-4111-8111-111111111111', tier: 'free' },
      }),
    },
    tickets,
    'queue-state-url.json',
  );
  const [first] = jobs.list('queued');
  first.event.issue.html_url = 'https://forge.example/o/a/issues/5?token=private#fragment';
  let view = buildQueue(dispatcher, repository, clock());
  assert.equal(view.waiting.find((row) => row.issue === 5)?.reason, 'dry run');
  assert.equal(view.waiting.find((row) => row.issue === 5)?.url, 'https://forge.example/o/a/issues/5');

  first.event.issue.html_url = 'https://user:password@forge.example/o/a/issues/5';
  view = buildQueue(dispatcher, repository, clock());
  assert.equal(view.waiting.find((row) => row.issue === 5)?.url, null);

  const release = jobs.list('queued').find((job) => job.event.issue.number === 80)!;
  release.label = 'release';
  dispatcher.config.routes.set('release', {
    ...dispatcher.config.routes.get('ai:ready')!,
    kind: 'release',
  });
  assert.equal(
    buildQueue(dispatcher, repository, clock()).waiting.find((row) => row.issue === 80)?.reason,
    'release held',
  );
  release.heldRelease = true;
  dispatcher.config.routes.set('release', dispatcher.config.routes.get('ai:ready')!);
  const projection = buildQueue(dispatcher, repository, clock());
  const held = projection.waiting.find((row) => row.issue === 80);
  assert.equal(held?.reason, 'release held');
  assert.equal(held?.kind, 'release');
  assert.ok(!projection.startable.some((row) => row.issue === 80));
  release.legacyReleaseStop = 'read_limit';
  assert.equal(
    buildQueue(dispatcher, repository, clock()).waiting.find((row) => row.issue === 80)?.reason,
    'release held: read retry limit reached; operator review needed',
  );
});

test('a read-only queue projection does not normalize elapsed clone breaker state in the ledger', async () => {
  const { dispatcher, jobs } = await setup(extra, tickets, 'queue-breaker.json');
  jobs.ledgerMeta.clone_breaker = {
    state: 'open',
    incident: 1,
    opened_at: 20,
    retry_at: clock() + 1,
    trial: null,
    notified: true,
    failures: [],
  };
  assert.equal(buildQueue(dispatcher, repository, clock()).waiting[0].reason, 'clone breaker');
  const after = clock() + 1;
  assert.equal(buildQueue(dispatcher, repository, after).startable.length, 6);
  assert.equal(jobs.meta.clone_breaker?.state, 'open');
});

test('the queue reflects live control limits and reads expired limits without changing the audit record', async (t) => {
  const { get, dispatcher, jobs } = await serve(t, { ...extra, MAX_CONCURRENT: '4' }, 'queue-runtime-limits.json');
  const [live] = jobs.list('queued');
  Object.assign(live, { status: 'running' });
  const now = Date.now();
  jobs.ledgerMeta.control_limits = {
    action: 'set',
    at: now - 60_000,
    actor: 'CONTROL_TOKEN',
    reason: 'exercise live limit',
    expires_at: now + 60_000,
    values: { max_concurrent: 1 },
  };
  const response = await get();
  assert.equal(response.status, 200);
  const limited = (await response.json()) as QueueView;
  assert.equal(limited.startable.length, 0);
  assert.equal(limited.waiting.length, 5);
  assert.ok(limited.waiting.every((row) => row.reason === 'global limit'));
  assert.equal(buildQueue(dispatcher, repository, now + 60_000).startable.length, 5);
  assert.equal(jobs.meta.control_limits?.action, 'set');
});
