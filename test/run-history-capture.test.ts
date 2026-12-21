// @ts-nocheck -- follow the existing loose HTTP test fixtures.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { historyRoot, RunHistory } from '#src/agent/run-history.js';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { createStateFiles } from '#src/runtime/files.js';
import { JobStore } from '#src/store/jobs.js';
import { env, event } from './helpers/direct.ts';

const now = Date.parse('2026-12-11T08:00:00Z');
const route = { profile: '22222222-2222-4222-8222-222222222222', tier: 'free' };
const snapshot = {
  repository: 'owner/hello',
  issue: 26,
  kind: 'issue',
  label: 'ai:ready',
  started: now - 1_000,
  finished: now,
  result: 'finished',
  conversationId: 'original/id',
};

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'run-history-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  return dir;
}

const json = (value) => Response.json(value);
const message = (text) => ({
  kind: 'MessageEvent',
  source: 'agent',
  llm_message: { role: 'assistant', content: [{ type: 'text', text }] },
});
const filename = (id) => 'conversation-' + createHash('sha256').update(id).digest('hex') + '.md';
const target = (root, run = snapshot) => join(root, 'owner__hello', String(run.issue), filename(run.conversationId));

async function fakeStore(t, api = async () => json({ items: [] })) {
  const dir = await temporary(t);
  const logs = [];
  const jobsFile = join(dir, 'jobs.json');
  const history = new RunHistory({
    jobsFile,
    api,
    logger: { error: (m) => logs.push(m) },
    secrets: () => ['fixture-private-value'],
  });
  return { dir, root: historyRoot(jobsFile), history, logs };
}

test('capture bounds paging, encodes the cursor and conversation, redacts, and atomically stores a private digest', async (t) => {
  const calls = [];
  const { root, history } = await fakeStore(t, async (method, path, body, repository) => {
    calls.push({ method, path, body, repository });
    return json({
      items: [message('Page ' + calls.length + ' fixture-private-value')],
      next_page_id: calls.length + 1 + '/+',
    });
  });
  await history.capture(snapshot).complete;
  const file = target(root);
  const digest = await readFile(file, 'utf8');
  assert.match(digest, /Page 5/);
  assert.doesNotMatch(digest, /fixture-private-value/);
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  for (const dir of [root, join(root, 'owner__hello'), join(root, 'owner__hello', '26')])
    assert.equal((await lstat(dir)).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(join(root, 'owner__hello', '26')), [filename(snapshot.conversationId)]);
  assert.deepEqual(
    calls,
    Array.from({ length: 5 }, (_, i) => ({
      method: 'GET',
      path:
        '/api/conversations/original%2Fid/events/search?limit=100&sort_order=TIMESTAMP' +
        (i ? '&page_id=' + (i + 1) + '%2F%2B' : ''),
      body: undefined,
      repository: 'owner/hello',
    })),
  );
});

test('repeated cursors stop and a bad later page discards all accumulated event text', async (t) => {
  let count = 0;
  let failure: 'status' | 'shape' | undefined;
  const { root, history, logs } = await fakeStore(t, async () => {
    if (++count === 2 && failure)
      return failure === 'status'
        ? new Response('forbidden raw body', { status: 403 })
        : json({ items: 'malformed payload' });
    return json({ items: [message('partial event text')], next_page_id: 'repeat' });
  });
  await history.capture(snapshot).complete;
  assert.equal(count, 2);
  assert.match(await readFile(target(root), 'utf8'), /partial event text/);

  for (const kind of ['status', 'shape'] as const) {
    count = 0;
    failure = kind;
    const run = { ...snapshot, conversationId: kind };
    await history.capture(run).complete;
    const digest = await readFile(target(root, run), 'utf8');
    assert.match(digest, /Result: finished/);
    assert.doesNotMatch(digest, /partial event text|forbidden raw body|malformed payload/);
  }
  assert.deepEqual(logs, ['could not read run history events', 'could not read run history events']);

  count = 0;
  await history.capture({ ...snapshot, conversationId: undefined, issue: 99 }).complete;
  assert.equal(count, 0);
  await assert.rejects(lstat(join(root, 'owner__hello', '99')), { code: 'ENOENT' });
});

test('capture rejects path escapes and an unsafe directory; pruning ignores symlinks', async (t) => {
  const { dir, root, history, logs } = await fakeStore(t);
  const outside = join(dir, 'outside');
  await mkdir(outside, { mode: 0o700 });
  const retained = '2020-01-01T00:00:00.000Z-ai:ready.md';
  await writeFile(join(outside, retained), 'outside');
  await mkdir(root, { mode: 0o700 });
  await symlink(outside, join(root, 'owner__hello'));
  await history.capture(snapshot).complete;
  await history.capture({ ...snapshot, repository: '../escape' }).complete;
  await history.prune(now, 1);
  assert.deepEqual(await readdir(outside), [retained]);
  assert.deepEqual(logs, ['could not write run history digest', 'could not write run history digest']);
});

test('prune expires only digests completed strictly before the retention cutoff, regardless of modification time', async (t) => {
  const { root, history } = await fakeStore(t);
  const cutoff = now - 24 * 60 * 60_000;
  const runs = [cutoff - 1, cutoff, cutoff + 1].map((finished, i) => ({
    ...snapshot,
    conversationId: 'retention-cutoff-' + i,
    started: finished - 1_000,
    finished,
  }));
  for (const run of runs) {
    const capture = history.capture(run);
    await (capture.complete ?? capture);
  }
  // Inspect the persisted finish times instead of assuming legacy or conversation-keyed filenames.
  const issueDir = join(root, 'owner__hello', '26');
  const stored = await Promise.all(
    (await readdir(issueDir)).map(async (name) => {
      const file = join(issueDir, name);
      return { file, digest: await readFile(file, 'utf8') };
    }),
  );
  assert.equal(stored.length, 3);
  const [expired, atCutoff, fresh] = runs.map(
    ({ finished }) =>
      stored.find(({ digest }) => digest.includes('Finished: ' + new Date(finished).toISOString()))?.file,
  );
  assert.ok(expired && atCutoff && fresh);

  // Restoring backups or copying a digest can reset its mtime without changing when its run ended.
  const { utimes } = await import('node:fs/promises');
  await utimes(expired, new Date(now), new Date(now));
  await utimes(fresh, new Date(cutoff - 60_000), new Date(cutoff - 60_000));
  await history.prune(now, 1);

  await assert.rejects(lstat(expired), { code: 'ENOENT' });
  assert.match(await readFile(atCutoff, 'utf8'), /Run history/);
  assert.match(await readFile(fresh, 'utf8'), /Run history/);
});

async function dispatcherFixture(t, settings = {}, events = async () => json({ items: [] })) {
  const dir = await temporary(t);
  let clock = now;
  const config = loadConfig(
    env({
      DATA_FILE: join(dir, 'deliveries.json'),
      RUN_HISTORY: '1',
      PAUSE_RESUMES: '1',
      LABEL_ROUTES: JSON.stringify({
        'ai:ready': route,
        'review:ok': { ...route, on: 'ci_success' },
        'main:red': { ...route, on: 'main_red' },
      }),
      ...settings,
    }),
  );
  const jobs = new JobStore(join(dir, 'jobs.json'));
  await jobs.load();
  const states = new Map();
  const eventsRead = [];
  const captured = [];
  const pruned = [];
  const logs = [];
  const fetch = async (url, request) => {
    const { hostname, pathname, search } = new URL(url);
    if (hostname === 'forge.example') {
      if (/\/issues\/\d+$/.test(pathname)) return json({ number: 26, state: 'open', labels: [{ name: 'ai:ready' }] });
      if (pathname.endsWith('/pulls/40'))
        return json({ number: 40, state: 'open', head: { sha: 'a'.repeat(40) }, labels: [] });
      return json([]);
    }
    const match = /^\/api\/conversations\/([^/]+)/.exec(pathname);
    if (pathname.endsWith('/events/search') && search.includes('limit=100')) {
      eventsRead.push(pathname + search);
      return events();
    }
    if (pathname.endsWith('/events/search')) return json({ items: [] });
    if (match && request.method === 'POST' && pathname.endsWith('/pause')) {
      states.set(match[1], 'paused');
      return new Response(null, { status: 202 });
    }
    if (match && request.method === 'GET') {
      if (states.get(match[1]) === '404') return new Response(null, { status: 404 });
      return json({ execution_status: states.get(match[1]) ?? 'running' });
    }
    return json({});
  };
  const dispatcher = createDispatcher(config, jobs, fetch, { error: (m) => logs.push(m) }, () => clock);
  const capture = dispatcher.runHistory.capture.bind(dispatcher.runHistory);
  dispatcher.runHistory.capture = (...args) => {
    const write = capture(...args);
    captured.push(write.complete);
    return write;
  };
  const prune = dispatcher.runHistory.prune.bind(dispatcher.runHistory);
  dispatcher.runHistory.prune = (...args) => {
    const scan = prune(...args);
    pruned.push(scan);
    return scan;
  };
  function add(id, state, label = 'ai:ready', pr?: number, status = 'running') {
    const input = {
      key: 'owner/hello#26:' + label,
      label,
      event: event(
        label,
        26,
        pr === undefined ? {} : { pull_request: { number: pr }, ci: { commit_sha: 'a'.repeat(40) } },
      ),
      status,
      created: clock - 1_000,
      started: status === 'running' ? clock - 1_000 : undefined,
      conversation_id: id,
    };
    states.set(id, state);
    jobs.add(input);
    return jobs.list().at(-1);
  }
  return {
    dispatcher,
    jobs,
    add,
    states,
    captured,
    pruned,
    eventsRead,
    logs,
    dir,
    root: historyRoot(jobs.file),
    time: (value) => {
      clock = value;
    },
  };
}

test('the real dispatcher captures worker and review attempts without blocking the run on events', async (t) => {
  let resolveEvents;
  const delayed = new Promise((resolve) => {
    resolveEvents = resolve;
  });
  const { dispatcher, add, captured, eventsRead, root } = await dispatcherFixture(t, {}, () => delayed);
  add('worker-1', 'finished');
  add('review-1', 'finished', 'review:ok', 40);
  const timeout = AbortSignal.timeout(2_000);
  await Promise.race([
    dispatcher.tick(),
    new Promise((_, reject) =>
      timeout.addEventListener('abort', () => reject(new Error('dispatcher awaited capture')), { once: true }),
    ),
  ]);
  assert.equal(captured.length, 2);
  await Promise.resolve();
  assert.equal(eventsRead.length, 2);
  assert.match(await readFile(target(root, { ...snapshot, conversationId: 'worker-1' }), 'utf8'), /Result: finished/);
  resolveEvents(json({ items: [] }));
  await Promise.all(captured);
  const worker = await readFile(target(root, { ...snapshot, conversationId: 'worker-1' }), 'utf8');
  const review = await readFile(target(root, { ...snapshot, conversationId: 'review-1' }), 'utf8');
  assert.match(worker, /Kind: issue[\s\S]*Tier: free[\s\S]*Conversation: worker-1/);
  assert.match(review, /Issue: #26[\s\S]*PR: #40[\s\S]*Kind: ci_success[\s\S]*Conversation: review-1/);
});

test('a main-red digest associates the synthetic PR number with the ticket of the exact merge', async (t) => {
  const { dispatcher, add, jobs, captured, root } = await dispatcherFixture(t);
  const run = add('revert-1', 'finished', 'main:red');
  const sha = 'a'.repeat(40);
  run.event.type = 'ci.main_failure';
  run.event.ci = { commit_sha: sha };
  jobs.merges.push(
    { repository: 'owner/other', number: 26, branch: 'ai/issue-555', sha, merged_at: now, two_keys: false },
    {
      repository: 'owner/hello',
      number: 26,
      branch: 'ai/issue-999',
      sha: 'b'.repeat(40),
      merged_at: now,
      two_keys: false,
    },
    { repository: 'owner/hello', number: 26, branch: 'ai/issue-94', sha, merged_at: now, two_keys: false },
  );
  await dispatcher.tick();
  await Promise.all(captured);
  const digest = await readFile(target(root, { ...snapshot, issue: 94, conversationId: 'revert-1' }), 'utf8');
  assert.match(digest, /Issue: #94[\s\S]*PR: #26[\s\S]*Kind: main_red/);
});

test('an error retry captures the old conversation, but a paused continuation is not captured early', async (t) => {
  const { dispatcher, add, captured, eventsRead, root, states, time } = await dispatcherFixture(t, {
    ERROR_RETRIES: '1',
  });
  const retried = add('retry-1', 'error');
  await dispatcher.tick();
  assert.equal(retried.status, 'queued');
  assert.equal(retried.conversation_id, undefined);
  assert.equal(captured.length, 1);
  await Promise.all(captured);
  assert.match(
    await readFile(target(root, { ...snapshot, conversationId: 'retry-1' }), 'utf8'),
    /Result: error[\s\S]*Conversation: retry-1/,
  );
  const continued = add('same-1', 'paused');
  await dispatcher.tick();
  assert.equal(continued.status, 'running');
  assert.equal(continued.conversation_id, 'same-1');
  assert.equal(captured.length, 1);
  assert.equal(eventsRead.length, 1);
  time(now + 60_000);
  states.set('same-1', 'finished');
  await dispatcher.tick();
  assert.equal(captured.length, 2);
  await Promise.all(captured);
  assert.match(
    await readFile(target(root, { ...snapshot, conversationId: 'same-1' }), 'utf8'),
    /Result: finished[\s\S]*Conversation: same-1/,
  );
});

test('disabled history performs no reads or writes even for a terminal run', async (t) => {
  const { dispatcher, add, captured, pruned, eventsRead, root } = await dispatcherFixture(t, { RUN_HISTORY: '0' });
  add('disabled-1', 'finished');
  await dispatcher.tick();
  assert.deepEqual([captured.length, pruned.length, eventsRead.length], [0, 0, 0]);
  await assert.rejects(lstat(root), { code: 'ENOENT' });
});

test('a failed write does not break the dispatcher or log remote event content', async (t) => {
  const { dispatcher, add, root, captured, logs } = await dispatcherFixture(t, {}, async () =>
    json({ items: [message('do not log this fixture')] }),
  );
  await writeFile(root, 'not a directory');
  const job = add('file-blocker', 'finished');
  await dispatcher.tick();
  await Promise.all(captured);
  assert.notEqual(job.status, 'running');
  assert.ok(logs.includes('could not write run history digest'));
  assert.doesNotMatch(logs.join('\n'), /do not log this fixture/);
});

test('zero retention keeps old digests while the dispatcher still captures finished runs', async (t) => {
  const { dispatcher, add, captured, pruned, root } = await dispatcherFixture(t, { RUN_HISTORY_DAYS: '0' });
  const dir = join(root, 'owner__hello', '26');
  const old = join(dir, '2020-01-01T00:00:00.000Z-ai:ready.md');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(old, 'old digest', { mode: 0o600 });
  const conversationId = 'new-worker-run';
  add(conversationId, 'finished');

  await dispatcher.tick();
  await Promise.all([...captured, ...pruned]);

  assert.equal(await readFile(old, 'utf8'), 'old digest');
  assert.match(await readFile(target(root, { ...snapshot, conversationId }), 'utf8'), /Conversation: new-worker-run/);
});

test('a dispatcher pass without runs prunes only expired digests at most hourly', async (t) => {
  const { dispatcher, root, dir, pruned, time } = await dispatcherFixture(t, { RUN_HISTORY_DAYS: '1' });
  const issueDir = join(root, 'owner__hello', '26');
  await mkdir(issueDir, { recursive: true, mode: 0o700 });
  const old = '2020-01-01T00:00:00.000Z-ai:ready.md';
  const afterFirst = '2020-01-01T00:00:00.000Z-ai:other.md';
  const fresh = new Date(now).toISOString() + '-ai:ready.md';
  for (const name of [old, fresh, 'notes.md']) await writeFile(join(issueDir, name), 'sample');
  await writeFile(join(dir, old), 'outside');
  await dispatcher.tick();
  await Promise.all(pruned);
  assert.deepEqual((await readdir(issueDir)).sort(), [fresh, 'notes.md'].sort());
  await writeFile(join(issueDir, afterFirst), 'sample');
  time(now + 59 * 60_000);
  await dispatcher.tick();
  await Promise.all(pruned);
  assert.ok((await readdir(issueDir)).includes(afterFirst));
  time(now + 60 * 60_000);
  await dispatcher.tick();
  await Promise.all(pruned);
  assert.deepEqual((await readdir(issueDir)).sort(), [fresh, 'notes.md'].sort());
  assert.equal(await readFile(join(dir, old), 'utf8'), 'outside');
});

test('zero retention leaves old digests in place', async (t) => {
  const { root, history } = await fakeStore(t);
  await history.capture(snapshot).complete;
  await history.prune(now + 100 * 24 * 60 * 60_000, 0);
  assert.match(await readFile(target(root), 'utf8'), /Run history/);
});

test('the first durable digest wins across restarts without losing another conversation in the same tick', async (t) => {
  const { dir, root, history } = await fakeStore(t, async () => json({ items: [message('original evidence')] }));
  const later = { ...snapshot, label: 'ai:other', finished: now + 30_000, result: 'deleted' };
  const restarted = new RunHistory({
    jobsFile: join(dir, 'jobs.json'),
    api: async () => {
      throw new Error('an installed digest must not fetch again');
    },
    logger: { error: assert.fail },
    secrets: () => [],
  });
  const a = history.capture(snapshot);
  const b = history.capture({ ...snapshot, conversationId: 'different' });
  await Promise.all([a.complete, b.complete]);
  await restarted.capture(later).complete;
  assert.deepEqual(
    (await readdir(join(root, 'owner__hello', '26'))).sort(),
    [filename(snapshot.conversationId), filename('different')].sort(),
  );
  assert.match(await readFile(target(root), 'utf8'), /Result: finished[\s\S]*original evidence/);
});

test('a provider-deleted conversation gets only its metadata, not an event request', async (t) => {
  const { dispatcher, add, captured, eventsRead, root } = await dispatcherFixture(t);
  add('already-deleted', '404');
  await dispatcher.tick();
  await Promise.all(captured);
  assert.equal(captured.length, 1);
  assert.deepEqual(eventsRead, []);
  const contents = await readFile(target(root, { ...snapshot, conversationId: 'already-deleted' }), 'utf8');
  assert.match(contents, /Result: deleted[\s\S]*Conversation: already-deleted/);
});

test('retention uses the finished time for stable digests and keeps compatible subgroup paths', async (t) => {
  const { root, history } = await fakeStore(t);
  const groups = { ...snapshot, repository: 'Some/GitLab/repo', finished: now - 60 * 60 * 1_000 };
  await history.capture(groups).complete;
  // The directory is lower-case, as for every casing of the repository; the digest keeps the name as the forge reported it.
  const path = join(root, 'some__gitlab__repo', '26', filename(snapshot.conversationId));
  await history.prune(now, 1);
  assert.match(await readFile(path, 'utf8'), /Repository: Some\/GitLab\/repo/);
  await history.prune(now + 2 * 24 * 60 * 60_000, 1);
  await assert.rejects(lstat(path), { code: 'ENOENT' });
});

test('failed create requests without a conversation ID never write a run digest', async (t) => {
  const { dispatcher, add, captured, root } = await dispatcherFixture(t);
  const queued = add(undefined, 'idle', 'ai:ready', undefined, 'queued');
  await dispatcher.tick(); // mock answers POST /api/conversations with 200 but no ID
  assert.equal(queued.status, 'queued');
  assert.equal(queued.attempts, 1);
  assert.equal(queued.conversation_id, undefined);
  assert.deepEqual(captured, []);
  await assert.rejects(lstat(root), { code: 'ENOENT' });
});

test('a provider-finished conversation can be classified as no delivery even without events', async (t) => {
  const { dispatcher, add, captured, root } = await dispatcherFixture(
    t,
    {},
    async () => new Response(null, { status: 404 }),
  );
  dispatcher.deliveryCheck.checkDelivery = async (job) => {
    job.result = 'no_delivery';
  };
  add('ended-empty', 'finished');
  await dispatcher.tick();
  await Promise.all(captured);
  const digest = await readFile(target(root, { ...snapshot, conversationId: 'ended-empty' }), 'utf8');
  assert.match(digest, /Result: finished[\s\S]*Outcome: no_delivery/);
  assert.doesNotMatch(digest, /## Final message/);
});

test('supported route label names never become path components', async (t) => {
  const { root, history } = await fakeStore(t);
  const run = { ...snapshot, label: 'review/next step' };
  await history.capture(run).complete;
  assert.match(await readFile(target(root, run), 'utf8'), /Label: review\/next step/);
});

test('a digest enriched after its events arrive is written through the state files helper: synced before the rename', async (t) => {
  // The helper gets a file system that records each step, so the order of the sync and the rename is observed, not assumed.
  const steps = [];
  const recording = {
    mkdir: (dir) => mkdir(dir, { recursive: true }),
    open: async (path, flags, mode) => {
      const handle = await open(path, flags, mode);
      return {
        writeFile: (value) => (steps.push('write'), handle.writeFile(value)),
        sync: () => (steps.push('sync'), handle.sync()),
        close: () => handle.close(),
      };
    },
    openDirectory: (path) => open(path, 'r'),
    rename: (from, to) => (steps.push('rename'), rename(from, to)),
    rm: (path) => rm(path, { force: true }),
    readText: (path) => readFile(path, 'utf8'),
  };
  const dir = await temporary(t);
  const logs = [];
  const history = new RunHistory({
    jobsFile: join(dir, 'jobs.json'),
    api: async () => json({ items: [message('the agent says hello')] }),
    logger: { error: (m) => logs.push(m) },
    secrets: () => [],
    files: createStateFiles(recording),
  });
  await history.capture(snapshot).complete;
  assert.deepEqual(logs, []);
  assert.match(await readFile(target(historyRoot(join(dir, 'jobs.json'))), 'utf8'), /the agent says hello/);
  assert.deepEqual(steps, ['write', 'sync', 'rename']);
});
