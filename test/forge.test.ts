// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { buildPrompt } from '#src/agent/prompt.js';
import { loadConfig } from '#src/config.js';
import { agentApi, createForge, createTransport } from '#src/forge/index.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';

const WORKER = '22222222-2222-4222-8222-222222222222';
const repo = 'owner/hello';
const quiet = { error() {} };
let dir;

const env = (extra = {}) => ({
  FORGE_WEBHOOK_SECRET: 'forge-test-secret-long-enough',
  OPENHANDS_API_URL: 'http://openhands:8000/',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  TICKET_PREFLIGHT: '0', // these tests are about other features: their tickets have no Steps, Files or Acceptance (test/ticket-preflight.test.ts)
  ALLOWED_REPOS: repo,
  LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: WORKER, tier: 'free' } }),
  FORGE_URL: 'https://forge.example/',
  FORGE_TOKEN: 'tok-secret-value',
  DATA_FILE: join(dir, 'deliveries.json'),
  ...extra,
});
const event = (number) => ({
  type: 'issues.labeled',
  label: 'ai:ready',
  repository: { full_name: repo, clone_url: 'https://forge.example/owner/hello.git', default_branch: 'main' },
  issue: { number, title: 'T', body: 'B', html_url: 'x', labels: ['ai:ready'] },
  sender: { login: 'marcel' },
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-forge-'));
});
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

test('FORGE defaults to forgejo, and an unsupported forge is refused with a clear message', () => {
  assert.equal(loadConfig(env()).forge, 'forgejo');
  assert.equal(loadConfig(env({ FORGE: 'Forgejo' })).forge, 'forgejo');
  assert.equal(loadConfig(env({ FORGE: 'gitea' })).forge, 'gitea');
  assert.throws(() => loadConfig(env({ FORGE: 'bitbucket' })), /FORGE must be forgejo, gitea, gitlab or github, not bitbucket/);
});

test('FORGE_URL, FORGE_TOKEN and FORGE_WEBHOOK_SECRET configure the forge', () => {
  const config = loadConfig(env());
  assert.equal(config.forgejoSecret, 'forge-test-secret-long-enough');
  assert.deepEqual(config.forgeAccess, { url: 'https://forge.example', token: 'tok-secret-value' });
});

test('the settings removed in 1.0.0 stop the start when they are still set, and say what to set instead', () => {
  assert.throws(
    () => loadConfig(env({ FORGEJO_URL: 'https://forge.example/' })),
    /FORGEJO_URL was removed in 1\.0\.0: set FORGE_URL instead .*AGENT_SECRETS/,
  );
  assert.throws(
    () => loadConfig(env({ FORGEJO_TOKEN: 'tok-secret-value' })),
    /FORGEJO_TOKEN was removed in 1\.0\.0: set FORGE_TOKEN instead/,
  );
  assert.throws(
    () => loadConfig(env({ FORGEJO_WEBHOOK_SECRET: 'forge-test-secret-long-enough' })),
    /FORGEJO_WEBHOOK_SECRET was removed in 1\.0\.0: set FORGE_WEBHOOK_SECRET instead/,
  );
  assert.throws(
    () => loadConfig(env({ HUMAN_REVIEW_ROUNDS: '1' })),
    /HUMAN_REVIEW_ROUNDS was removed in 1\.0\.0: .*remove the variable/,
  );
  assert.throws(
    () => loadConfig(env({ HANDBACK_HANDLING: '0' })),
    /HANDBACK_HANDLING was removed in 1\.0\.0: .*remove the variable/,
  );
  assert.doesNotThrow(() => loadConfig(env({ FORGEJO_URL: '' })), 'an empty one is not set');
  assert.throws(() => loadConfig(env({ FORGE_URL: 'ftp://x' })), /FORGE_URL/);
  assert.throws(() => loadConfig(env({ FORGE_WEBHOOK_SECRET: 'short' })), /FORGE_WEBHOOK_SECRET must be at least 16/);
});

test('MERGE_POLICY and REMIND_AFTER_DAYS accept the neutral names', () => {
  assert.doesNotThrow(() => loadConfig(env({ MERGE_POLICY: JSON.stringify({ [repo]: { deny: ['.forgejo/**'] } }) })));
  assert.throws(
    () =>
      loadConfig(
        env({
          FORGE_URL: undefined,
          FORGE_TOKEN: undefined,
          MERGE_POLICY: JSON.stringify({ [repo]: { deny: ['x'] } }),
        }),
      ),
    /MERGE_POLICY needs/,
  );
});

test('AGENT_SECRETS hands the neutral names to the agent under the names its prompt uses', () => {
  const config = loadConfig(env({ AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL' }));
  assert.deepEqual(config.agentSecrets, { FORGEJO_TOKEN: 'tok-secret-value', FORGEJO_URL: 'https://forge.example/' });
  assert.throws(
    () => loadConfig(env({ FORGE_TOKEN: undefined, AGENT_SECRETS: 'FORGE_TOKEN' })),
    /AGENT_SECRETS names FORGE_TOKEN, but it is not set/,
  );
});

test('the paths an agent calls come from the forge', () => {
  const api = agentApi({ forge: 'forgejo' }, repo);
  assert.equal(api.pullReviews(7), '$FORGEJO_URL/api/v1/repos/owner/hello/pulls/7/reviews');
  assert.equal(api.issueLabel(7, '<id>'), '$FORGEJO_URL/api/v1/repos/owner/hello/issues/7/labels/<id>');
  const prompt = buildPrompt(event(5), loadConfig(env()));
  assert.ok(prompt.includes(api.issueComments(5)));
  assert.ok(prompt.includes('the FORGEJO_TOKEN and FORGEJO_URL secrets'));
});

test('the Forgejo implementation turns operations into Forgejo API calls', async () => {
  const calls = [];
  const forge = createForge({ forge: 'forgejo' }, async (repository, method, path, body) => {
    calls.push([repository, method, path, body]);
    return method === 'GET' && path === '/labels?limit=100' ? [{ id: 3, name: 'ai:x' }] : { id: 9 };
  });
  await forge.listPulls(repo, { state: 'open', limit: 50 });
  await forge.pullFiles(repo, 4, 50, 2);
  assert.equal(await forge.updateBranch(repo, 4), 'updated');
  await forge.mergePull(repo, 4, { method: 'squash', headSha: 'abc', deleteBranch: true });
  await forge.submitReview(repo, 4, 'request_changes', 'no', 'abc');
  await forge.listReviews(repo, 4);
  assert.deepEqual(await forge.findOrCreateLabel(repo, 'ai:x', '#fff'), { id: 3, name: 'ai:x' });
  assert.deepEqual(
    calls.map(([, method, path]) => method + ' ' + path),
    [
      'GET /pulls?state=open&limit=50',
      'GET /pulls/4/files?limit=50&page=2',
      'POST /pulls/4/update?style=rebase',
      'POST /pulls/4/merge',
      'POST /pulls/4/reviews',
      'GET /pulls/4/reviews',
      'GET /labels?limit=100',
    ],
  );
  assert.deepEqual(calls[3][3], { Do: 'squash', head_commit_id: 'abc', delete_branch_after_merge: true });
  assert.deepEqual(calls[4][3], { event: 'REQUEST_CHANGES', body: 'no', commit_id: 'abc' });
  assert.equal(forge.isWip('WIP: x'), true);
  assert.equal(forge.stripWip('[WIP] x'), 'x');
  const conflicting = createForge({ forge: 'forgejo' }, async () => {
    throw new Error('POST /pulls/4/update?style=rebase -> HTTP 409');
  });
  assert.equal(await conflicting.updateBranch(repo, 4), 'conflict');
  const broken = createForge({ forge: 'forgejo' }, async () => {
    throw new Error('POST /x -> HTTP 500');
  });
  await assert.rejects(broken.updateBranch(repo, 4), /HTTP 500/);
});

test('the Forgejo implementation adds a dependency with the owner, repo and index of the issue it waits for', async () => {
  const calls = [];
  const forge = createForge({ forge: 'forgejo' }, async (repository, method, path, body) => {
    calls.push([repository, method, path, body]);
    return {};
  });
  await forge.addDependency('owner/hello', 7, 5);
  assert.deepEqual(calls, [
    ['owner/hello', 'POST', '/issues/7/dependencies', { index: 5, owner: 'owner', repo: 'hello' }],
  ]);
});

test('the dry run stops a forge write below the interface: the transport logs it and sends nothing', async () => {
  const config = loadConfig(env({ DRY_RUN: '1' }));
  const sent = [];
  const writes = [];
  const dry = { record: (...args) => writes.push(args) };
  const forge = createForge(
    config,
    createTransport(
      config,
      async (url) => {
        sent.push(url);
        return { ok: true, status: 200, json: async () => [] };
      },
      dry,
    ),
  );
  await forge.addComment(repo, 3, 'hello');
  await forge.listComments(repo, 3, 100);
  assert.equal(writes.length, 1);
  assert.equal(sent.length, 1, 'only the read went out');
});

test('Forgejo listComments keeps the old limit-only URL and appends page when given', async () => {
  const sent = [];
  const forge = createForge({ forge: 'forgejo' }, async (_repository, _method, path) => {
    sent.push(path);
    return [];
  });
  await forge.listComments(repo, 3, 100);
  await forge.listComments(repo, 3, 100, 'issue', 2);
  assert.deepEqual(sent, ['/issues/3/comments?limit=100', '/issues/3/comments?limit=100&page=2']);
});

// A forge that is not Forgejo: the dispatcher and the merger must work against the interface alone.
function fakeForge(state) {
  const calls = [];
  const forge = new Proxy(
    { kind: 'forgejo', calls },
    {
      get: (target, name) => {
        if (name in target) return target[name];
        if (name === 'isWip') return (title) => /^draft:/i.test(title);
        if (name === 'stripWip') return (title) => title.replace(/^draft:\s*/i, '');
        return async (...args) => {
          calls.push(
            String(name) +
              '(' +
              args
                .slice(1)
                .map((arg) => (typeof arg === 'object' ? JSON.stringify(arg) : arg))
                .join(', ') +
              ')',
          );
          if (!(name in state)) throw new Error('unexpected forge call: ' + String(name));
          return typeof state[name] === 'function' ? state[name](...args) : state[name];
        };
      },
    },
  );
  return forge;
}

test('a fake forge drives the dispatcher: dependencies hold a job back, a closed issue releases it', async () => {
  const config = loadConfig(env());
  const jobs = new JobStore(join(dir, 'jobs.json'));
  await jobs.load();
  const blocker = { number: 11, state: 'open' };
  const forge = fakeForge({
    dependencies: () => (blocker.state === 'open' ? [blocker] : []),
    blocks: [{ number: 12, state: 'open', labels: [] }],
    getIssue: { number: 12, state: 'open', labels: [] },
  });
  const send = async () => {
    throw new Error('nothing may go over HTTP: the forge is the fake');
  };
  const dispatcher = createDispatcher(config, jobs, send, quiet);
  dispatcher.forge = forge;
  dispatcher.api = async () => ({ ok: true, status: 200, json: async () => ({ id: 'c1' }) });
  assert.deepEqual(await dispatcher.enqueue(event(12)), { status: 'waiting' });
  assert.equal(jobs.list(true)[0].status, 'waiting');
  assert.deepEqual(jobs.list(true)[0].waiting_for, [11]);
  blocker.state = 'closed';
  assert.equal(await dispatcher.onClosed({ ...event(11), type: 'issues.closed' }), 'started #12');
  assert.equal(jobs.list(true)[0].status, 'queued');
  // The start is a pass of the dispatcher, which runs in the background after onClosed: wait for it.
  await dispatcher.tick();
  // The last two reads are the looks the dispatcher takes before it starts a worker: the early guard on the
  // picked job and the late guard just before the conversation (both see dependencies added after queueing).
  // The labels are read in between: a hold put on while the ticket waited stops the start (#1783).
  // The worker's reviews and comments are read once before its conversation starts (#1638).
  assert.deepEqual(forge.calls, [
    'dependencies(12)',
    'blocks(11)',
    'dependencies(12)',
    'dependencies(12)',
    'getIssue(12)',
    'listComments(12, 100, issue)',
    'dependencies(12)',
  ]);
});

test('a fake forge drives the merger: review comment, status, files and merge go through the interface', async () => {
  const config = loadConfig(
    env({ MERGE_POLICY: JSON.stringify({ [repo]: { deny: ['.forgejo/**'] } }), APPROVAL_GRACE_SECONDS: '0' }),
  );
  const jobs = new JobStore(join(dir, 'jobs.json'));
  await jobs.load();
  const dispatcher = createDispatcher(
    config,
    jobs,
    async () => {
      throw new Error('no HTTP');
    },
    quiet,
  );
  const forge = fakeForge({
    getPull: {
      number: 34,
      state: 'open',
      merged: false,
      mergeable: true,
      title: 'Draft: Fix it',
      head: { ref: 'ai/issue-26', sha: 'cafe0000cafe' },
      labels: [{ id: 1, name: 'ai:approved' }],
    },
    commitTime: '2026-11-15T10:00:00Z',
    listComments: [{ created_at: '2026-11-15T11:00:00Z', body: 'Verdict: OK ' + 'x'.repeat(400) }],
    commitStatus: { state: 'success', total_count: 1 },
    pullFiles: (repository, number, limit, page) => (page === 1 ? [{ filename: 'src/a.ts' }] : []),
    setPullTitle: undefined,
    mergePull: undefined,
    addComment: undefined,
    closeIssue: undefined,
  });
  dispatcher.merger.forge = forge;
  const outcome = await dispatcher.approve({
    ...event(26),
    type: 'pull_request.approved',
    pull_request: { number: 34, head_ref: 'ai/issue-26' },
  });
  assert.equal(outcome, 'merged');
  assert.ok(
    forge.calls.includes('setPullTitle(34, Fix it)'),
    "the work in progress marker is the forge's: Draft: here",
  );
  assert.ok(forge.calls.includes('mergePull(34, {"method":"merge","headSha":"cafe0000cafe","deleteBranch":true})'));
  assert.ok(forge.calls.includes('closeIssue(26)'));
});

const tagPages = (pages, sent) => async (url) => {
  sent.push(url);
  const page = Number(new URL(url).searchParams.get('page'));
  return { ok: true, status: 200, json: async () => (pages[page] || []).map((name) => ({ name, commit: {} })) };
};
test('Forgejo listTags reads every page until an empty one, including a short nonempty page, in API order', async () => {
  const config = loadConfig(env());
  const sent = [];
  const forge = createForge(
    config,
    createTransport(config, tagPages({ 1: ['v1', 'v2'], 2: ['v3'], 3: ['v4', 'v5'], 4: [] }, sent)),
  );
  assert.deepEqual(await forge.listTags(repo), ['v1', 'v2', 'v3', 'v4', 'v5']);
  assert.deepEqual(
    sent.map((url) => new URL(url).search),
    ['?limit=50&page=1', '?limit=50&page=2', '?limit=50&page=3', '?limit=50&page=4'],
  );
  assert.ok(sent.every((url) => new URL(url).pathname.endsWith('/tags')));
});
test('Forgejo listTags of a repository without tags is empty after one request', async () => {
  const config = loadConfig(env());
  const sent = [];
  const forge = createForge(config, createTransport(config, tagPages({}, sent)));
  assert.deepEqual(await forge.listTags(repo), []);
  assert.equal(sent.length, 1);
});
test('Forgejo listTags rejects when a later page fails instead of returning the earlier pages', async () => {
  const config = loadConfig(env());
  const sent = [];
  const forge = createForge(
    config,
    createTransport(config, async (url) => {
      sent.push(url);
      if (new URL(url).searchParams.get('page') === '2') return { ok: false, status: 500, json: async () => null };
      return { ok: true, status: 200, json: async () => [{ name: 'v1' }] };
    }),
  );
  await assert.rejects(forge.listTags(repo), /GET \/tags\?limit=50&page=2 -> HTTP 500/);
  assert.equal(sent.length, 2);
});

// A wire of real Response objects: the transport parses them exactly as it parses the forge's.
const commitId = (n) => n.toString(16).padStart(40, '0');
const commitRows = (entries) => entries.map(([n, message]) => ({ sha: commitId(n), commit: { message } }));
const commitsWire = (pages, sent) => async (url) => {
  const { pathname, searchParams } = new URL(url);
  sent.push(pathname + '?' + searchParams);
  const page = pages[Number(searchParams.get('page'))];
  if (page === undefined) return new Response('[]', { status: 200, headers: { 'x-total-count': '2' } });
  const headers = {};
  if (page.total !== undefined) headers['x-total-count'] = page.total;
  if (page.next) headers.link = '<https://forge.example/elsewhere?page=9>; rel="next"';
  return new Response(JSON.stringify(page.rows), { status: 200, headers });
};
const commitsForge = (pages, sent, kind = 'forgejo') => {
  const config = loadConfig(env());
  return createForge({ forge: kind }, createTransport(config, commitsWire(pages, sent)));
};

test('Forgejo pullCommitSubjects reads every page and keeps the subject of the second commit', async () => {
  const sent = [];
  const forge = commitsForge(
    {
      1: { rows: commitRows([[1, 'feat: first subject\n\nthe body says more']]), total: '2', next: true },
      2: { rows: commitRows([[2, 'test: second subject\r\nwith a CRLF ending']]), total: '2' },
    },
    sent,
  );
  assert.deepEqual(await forge.pullCommitSubjects(repo, 7), ['feat: first subject', 'test: second subject']);
  assert.deepEqual(sent, ['/api/v1/repos/owner/hello/pulls/7/commits?page=1&limit=50', '/api/v1/repos/owner/hello/pulls/7/commits?page=2&limit=50']);
});

test('Gitea inherits pullCommitSubjects from Forgejo', async () => {
  const sent = [];
  const forge = commitsForge({ 1: { rows: commitRows([[1, 'fix: one subject']]), total: '1' } }, sent, 'gitea');
  assert.deepEqual(await forge.pullCommitSubjects(repo, 3), ['fix: one subject']);
  assert.equal(sent.length, 1);
});

test('Forgejo pullCommitSubjects of a pull request without commits is an empty list, not a failure', async () => {
  const sent = [];
  const forge = commitsForge({ 1: { rows: [], total: '0' } }, sent);
  assert.deepEqual(await forge.pullCommitSubjects(repo, 7), []);
  assert.equal(sent.length, 1);
});

test('Forgejo pullCommitSubjects reads on through short pages until an empty terminal page when there is no total', async () => {
  const sent = [];
  const forge = commitsForge(
    {
      1: { rows: commitRows([[1, 'a: one']]) },
      2: { rows: commitRows([[2, 'b: two']]) },
      3: { rows: [] },
    },
    sent,
  );
  assert.deepEqual(await forge.pullCommitSubjects(repo, 7), ['a: one', 'b: two']);
  assert.equal(sent.length, 3);
});

test('Forgejo pullCommitSubjects rejects a duplicate commit sha', async () => {
  const sent = [];
  const forge = commitsForge(
    {
      1: { rows: commitRows([[1, 'a: one']]), total: '2', next: true },
      2: { rows: commitRows([[1, 'a: again']]), total: '2' },
    },
    sent,
  );
  await assert.rejects(forge.pullCommitSubjects(repo, 7), /a commit sha repeats/);
});

test('Forgejo pullCommitSubjects rejects a malformed commit sha and a missing message', async () => {
  const sent = [];
  const badSha = commitsForge({ 1: { rows: [{ sha: 'short', commit: { message: 'a: one' } }], total: '1' } }, sent);
  await assert.rejects(badSha.pullCommitSubjects(repo, 7), /malformed sha/);
  const sent2 = [];
  const noMessage = commitsForge({ 1: { rows: [{ sha: commitId(1), commit: {} }], total: '1' } }, sent2);
  await assert.rejects(noMessage.pullCommitSubjects(repo, 7), /no message/);
});

test('Forgejo pullCommitSubjects rejects a changed or contradictory total', async () => {
  const sent = [];
  const changed = commitsForge(
    {
      1: { rows: commitRows([[1, 'a: one']]), total: '2', next: true },
      2: { rows: commitRows([[2, 'b: two']]), total: '3' },
    },
    sent,
  );
  await assert.rejects(changed.pullCommitSubjects(repo, 7), /total count changed mid-read/);
  const sent2 = [];
  const malformed = commitsForge({ 1: { rows: [], total: 'many' } }, sent2);
  await assert.rejects(malformed.pullCommitSubjects(repo, 7), /malformed total count/);
});

test('Forgejo pullCommitSubjects rejects a next marker at the total and an empty page that promises more', async () => {
  const sent = [];
  const atTotal = commitsForge({ 1: { rows: commitRows([[1, 'a: one']]), total: '1', next: true } }, sent);
  await assert.rejects(atTotal.pullCommitSubjects(repo, 7), /next-page link contradicts the total count/);
  const sent2 = [];
  const promising = commitsForge({ 1: { rows: [], next: true } }, sent2);
  await assert.rejects(promising.pullCommitSubjects(repo, 7), /an empty page still promises more/);
});

test('Forgejo pullCommitSubjects throws on a failed response instead of returning the earlier pages', async () => {
  const sent = [];
  const forge = createForge(
    loadConfig(env()),
    createTransport(loadConfig(env()), async (url) => {
      sent.push(url);
      if (new URL(url).searchParams.get('page') === '2')
        return new Response('nope', { status: 500 });
      return new Response(JSON.stringify(commitRows([[1, 'a: one']])), {
        status: 200,
        headers: { 'x-total-count': '2', link: '<https://forge.example/x?page=2>; rel="next"' },
      });
    }),
  );
  await assert.rejects(forge.pullCommitSubjects(repo, 7), /HTTP 500/);
  assert.equal(sent.length, 2);
});

test('Forgejo updateIssueBody PATCHes the issue endpoint with only the body and propagates a failure', async () => {
  const calls = [];
  const forge = createForge({ forge: 'forgejo' }, async (repository, method, path, body) => {
    calls.push([repository, method, path, body]);
    return { id: 9 };
  });
  await forge.updateIssueBody(repo, 12, 'new **body**');
  assert.deepEqual(calls, [[repo, 'PATCH', '/issues/12', { body: 'new **body**' }]]);
  const broken = createForge({ forge: 'forgejo' }, async () => {
    throw new Error('PATCH /issues/12 -> HTTP 500');
  });
  await assert.rejects(broken.updateIssueBody(repo, 12, 'x'), /HTTP 500/);
});
test('updateIssueBody is a write: the dry run logs it and sends nothing', async () => {
  const config = loadConfig(env({ DRY_RUN: '1' }));
  const sent = [];
  const writes = [];
  const forge = createForge(
    config,
    createTransport(
      config,
      async (url) => {
        sent.push(url);
        return { ok: true, status: 200, json: async () => ({}) };
      },
      { record: (...args) => writes.push(args) },
    ),
  );
  await forge.updateIssueBody(repo, 12, 'new');
  assert.equal(writes.length, 1);
  assert.equal(sent.length, 0);
});

const depPayload = (number, repository) => ({ number, state: 'open', title: 't' + number, repository });
const depRepo = (full_name) => ({ id: 1, name: 'x', owner: 'marcel', full_name });
const depForge = (kind, answer) => createForge({ forge: kind }, async () => answer);

test('foreign target keeps its repository', async () => {
  const result = await depForge('forgejo', [depPayload(5, depRepo('Marcel/Other'))]).dependencies('marcel/a', 1);
  assert.equal(result[0].dependencyRepository, 'marcel/other');
  assert.equal(result[0].title, 't5');
});

test('same number in two repositories stays distinguishable', async () => {
  const result = await depForge('forgejo', [
    depPayload(5, depRepo('marcel/a')),
    depPayload(5, depRepo('marcel/b')),
  ]).dependencies('marcel/a', 1);
  assert.equal(result.length, 2);
  assert.notEqual(result[0].dependencyRepository, result[1].dependencyRepository);
});

test('no repository key is a local shape', async () => {
  const result = await depForge('forgejo', [{ number: 5, state: 'open' }]).dependencies('marcel/a', 1);
  assert.equal('dependencyRepository' in result[0], false);
});

test('unusable identity is the empty string', async () => {
  const answer = [
    depPayload(1, null),
    depPayload(2, {}),
    depPayload(3, { full_name: 7 }),
    depPayload(4, { full_name: '  ' }),
    null,
  ];
  const result = await depForge('forgejo', answer).dependencies('marcel/a', 1);
  assert.deepEqual(
    result.map((issue) => issue.dependencyRepository),
    ['', '', '', '', ''],
  );
});

test('non-list answer throws', async () => {
  await assert.rejects(depForge('forgejo', {}).dependencies('marcel/a', 1), /did not answer with a list/);
});

test('gitea inherits', async () => {
  const answer = [depPayload(5, depRepo('Marcel/Other')), { number: 6, state: 'open' }];
  const gitea = await depForge('gitea', answer).dependencies('marcel/a', 1);
  assert.deepEqual(gitea, await depForge('forgejo', answer).dependencies('marcel/a', 1));
  assert.equal(gitea[0].dependencyRepository, 'marcel/other');
});

const comment = (id) => ({
  id,
  user: { login: 'user' + id },
  created_at: '2026-01-0' + id + 'T00:00:00Z',
  body: 'comment ' + id,
});

test('Forgejo listIssueCommentPage cuts bounded, distinct pages from the full list the forge answers with', async () => {
  const sent = [];
  // Forgejo ignores limit and page on this endpoint: the fake answers with all five comments whatever the query says.
  const forge = createForge({ forge: 'forgejo' }, async (repository, method, path) => {
    sent.push([repository, method, path]);
    return [1, 2, 3, 4, 5].map(comment);
  });
  const page1 = await forge.listIssueCommentPage(repo, 7, 2, 1);
  const page2 = await forge.listIssueCommentPage(repo, 7, 2, 2);
  const page3 = await forge.listIssueCommentPage(repo, 7, 2, 3);
  const page4 = await forge.listIssueCommentPage(repo, 7, 2, 4);
  assert.deepEqual(page1, { comments: [comment(1), comment(2)], hasMore: true });
  assert.deepEqual(page2, { comments: [comment(3), comment(4)], hasMore: true });
  assert.deepEqual(page3, { comments: [comment(5)], hasMore: false });
  assert.deepEqual(page4, { comments: [], hasMore: false });
  assert.deepEqual(sent, Array(4).fill([repo, 'GET', '/issues/7/comments']));
});

test('Forgejo listIssueCommentPage caps a page at 50 comments', async () => {
  const sent = [];
  const all = Array.from({ length: 120 }, (_, index) => ({ ...comment(1), id: index + 1 }));
  const forge = createForge({ forge: 'forgejo' }, async (repository, method, path) => {
    sent.push([repository, method, path]);
    return all;
  });
  const page = await forge.listIssueCommentPage(repo, 7, 500, 2);
  assert.deepEqual(
    page.comments.map((entry) => entry.id),
    all.slice(50, 100).map((entry) => entry.id),
  );
  assert.equal(page.hasMore, true);
  assert.deepEqual(sent, [[repo, 'GET', '/issues/7/comments']]);
});

test('Forgejo listIssueCommentPage rejects non-array answers', async () => {
  for (const answer of [{}, null]) {
    const forge = createForge({ forge: 'forgejo' }, async () => answer);
    await assert.rejects(forge.listIssueCommentPage(repo, 7, 2, 1), /did not answer with a list/);
  }
});

test('Forgejo listIssueCommentPage rejects malformed entries before slicing and accepts absent optional fields', async () => {
  const valid = { body: 'a comment without optional metadata', created_at: '2026-01-01T00:00:00Z' };
  const clean = createForge({ forge: 'forgejo' }, async () => [valid]);
  assert.deepEqual(await clean.listIssueCommentPage(repo, 7, 1, 1), { comments: [valid], hasMore: false });
  for (const bad of [
    null,
    {},
    [],
    { ...valid, body: 1 },
    { ...valid, created_at: 1 },
    { ...valid, id: '1' },
    { ...valid, id: 1.5 },
    { ...valid, html_url: 1 },
    { ...valid, user: null },
    { ...valid, user: [] },
    { ...valid, user: { login: 1 } },
  ]) {
    const forge = createForge({ forge: 'forgejo' }, async () => [valid, bad]);
    await assert.rejects(forge.listIssueCommentPage(repo, 7, 1, 1), /returned a malformed comment/);
  }
});

test('Forgejo listIssueCommentPage rejects invalid limit and page', async () => {
  const forge = createForge({ forge: 'forgejo' }, async () => []);
  await assert.rejects(forge.listIssueCommentPage(repo, 7, 0, 1), /limit and page must be positive safe integers/);
  await assert.rejects(forge.listIssueCommentPage(repo, 7, -1, 1), /limit and page must be positive safe integers/);
  await assert.rejects(forge.listIssueCommentPage(repo, 7, 1.5, 1), /limit and page must be positive safe integers/);
  await assert.rejects(forge.listIssueCommentPage(repo, 7, 2, 0), /limit and page must be positive safe integers/);
  await assert.rejects(forge.listIssueCommentPage(repo, 7, 2, -1), /limit and page must be positive safe integers/);
});

test('Forgejo listIssueCommentPage rejects transport errors', async () => {
  const forge = createForge({ forge: 'forgejo' }, async () => {
    throw new Error('GET /issues/7/comments?limit=2&page=1 -> HTTP 500');
  });
  await assert.rejects(forge.listIssueCommentPage(repo, 7, 2, 1), /HTTP 500/);
});

test('gitea inherits listIssueCommentPage', async () => {
  const sent = [];
  const answer = [1, 2, 3].map(comment);
  const gitea = createForge({ forge: 'gitea' }, async (repository, method, path) => {
    sent.push([repository, method, path]);
    return answer;
  });
  const forgejo = createForge({ forge: 'forgejo' }, async () => answer);
  assert.deepEqual(await gitea.listIssueCommentPage(repo, 7, 2, 1), await forgejo.listIssueCommentPage(repo, 7, 2, 1));
  assert.deepEqual(sent, [[repo, 'GET', '/issues/7/comments']]);
});
