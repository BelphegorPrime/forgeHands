// @ts-nocheck -- the fake forge servers implement only the calls the ticket release and the hand-over use.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConfiguredForge } from '#src/forge/index.js';
import { createApp } from '#src/server/app.js';
import { TicketJournal } from '#src/release/ticket-journal.js';
import { DeliveryStore } from '#src/store/deliveries.js';
import { signPayload } from '#src/webhook/security.js';
import { build, quiet, repo } from './helpers/direct.ts';

const ALPHA_SECRET = 'alpha-webhook-secret-0123';
const BETA_SECRET = 'beta-webhook-secret-0123';
const sha = 'a'.repeat(40);
const b64 = (text) => Buffer.from(text).toString('base64');
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// Two Forgejo servers in memory: each keeps its own tags and releases and logs every call it gets.
function fakeServers() {
  const servers = new Map();
  for (const origin of ['https://alpha.example', 'https://beta.example'])
    servers.set(origin, { log: [], tags: new Map(), releases: new Map() });
  const send = async (url, init = {}) => {
    const target = new URL(String(url));
    const server = servers.get(target.origin);
    const method = init.method || 'GET';
    const path = target.pathname.replace(/^\/api\/v1\/repos\/owner\/hello/, '') + target.search;
    server.log.push(method + ' ' + path);
    if (method === 'GET' && path === '') return json({ default_branch: 'master', full_name: repo });
    if (method === 'GET' && path.startsWith('/contents/')) {
      const file = decodeURIComponent(path.slice('/contents/'.length).split('?')[0]);
      const text = {
        'package.json': '{"version":"1.2.0"}',
        'package-lock.json': '{"version":"1.2.0"}',
        'CHANGELOG.md': '# Changes\n\n## 1.2.0\n\n- Fixes the thing\n',
      }[file];
      return text === undefined
        ? json({ message: 'not found' }, 404)
        : json({ type: 'file', sha: 'blob', content: b64(text) });
    }
    if (method === 'GET' && path.startsWith('/tags?'))
      return json(path.includes('page=1') ? [...server.tags].map(([name]) => ({ name })) : []);
    if (method === 'GET' && path.startsWith('/tags/')) {
      const tag = decodeURIComponent(path.slice('/tags/'.length));
      return server.tags.has(tag) ? json({ commit: { sha: server.tags.get(tag) } }) : json({}, 404);
    }
    if (method === 'POST' && path === '/tags') {
      const input = JSON.parse(init.body);
      server.tags.set(input.tag_name, input.target);
      return json({}, 201);
    }
    if (method === 'GET' && path.startsWith('/releases/tags/')) {
      const tag = decodeURIComponent(path.slice('/releases/tags/'.length));
      return server.releases.has(tag) ? json(server.releases.get(tag)) : json({}, 404);
    }
    if (method === 'POST' && path === '/releases') {
      const input = JSON.parse(init.body);
      server.releases.set(input.tag_name, {
        tag_name: input.tag_name,
        draft: false,
        target_commitish: input.target_commitish,
      });
      return json({}, 201);
    }
    if (method === 'GET' && path.startsWith('/issues?')) return json([]);
    if (method === 'POST' && path.endsWith('/comments')) return json({}, 201);
    if (method === 'GET' && path.startsWith('/labels?')) return json([]);
    if (method === 'POST' && path === '/labels') return json({ id: 5, name: JSON.parse(init.body).name }, 201);
    if (method === 'POST' && path.endsWith('/labels')) return json([]);
    return json({ message: 'unexpected call' }, 404);
  };
  return { servers, send, log: (origin) => servers.get(origin).log };
}

// Two servers in one ForgeHands: alpha hosts nothing bound, beta hosts the repository.
async function fixture(
  t,
  {
    bindings = new Map([[repo, 'beta']]),
    alphaSecret = ALPHA_SECRET,
    betaSecret = BETA_SECRET,
    listed = ['alpha', 'beta'],
    flatUrl = '',
  } = {},
) {
  const fakes = fakeServers();
  const { config, dispatcher } = await build({
    HUMAN_LOGIN: 'marcel',
    RELEASE_ALLOWED_SENDERS: 'release-operator',
    RELEASE_REPOS: JSON.stringify({ [repo]: { required_checks: [] } }),
    ALLOWED_REPOS: repo,
    RELEASE_TICKETS: '1',
  });
  if (flatUrl) config.forgeAccess.url = flatUrl;
  config.forgeInstances = [
    { name: 'alpha', kind: 'forgejo', url: 'https://alpha.example', token: 'token-alpha', webhookSecret: alphaSecret },
    { name: 'beta', kind: 'forgejo', url: 'https://beta.example', token: 'token-beta', webhookSecret: betaSecret },
  ].filter((server) => listed.includes(server.name));
  config.repositoryInstanceRouting = {
    bindings,
    instances: new Map([
      ['alpha', { url: 'https://alpha.example', kind: 'forgejo' }],
      ['beta', { url: 'https://beta.example', kind: 'forgejo' }],
    ]),
  };
  const store = new DeliveryStore(config.dataFile);
  await store.load();
  const server = createApp(config, store, fakes.send, quiet, dispatcher);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const post = async ({ payload, event = 'pull_request', delivery = 'delivery-1', secret = BETA_SECRET }) => {
    const body = Buffer.from(JSON.stringify(payload));
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/webhooks/forgejo', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forgejo-event': event,
        'x-forgejo-delivery': delivery,
        'x-forgejo-signature': signPayload(secret, body),
      },
      body,
    });
    return { code: res.status, ...(await res.json()) };
  };
  return { post, fakes, config, dispatcher };
}

function merged({ labels = ['release'], merger = 'release-operator', number = 7 } = {}) {
  return {
    action: 'closed',
    repository: { full_name: repo },
    pull_request: {
      number,
      merged: true,
      merge_commit_sha: sha,
      base: { ref: 'master' },
      labels: labels.map((name) => ({ name })),
      body: '',
    },
    sender: { login: merger },
  };
}

const writes = (log) => log.filter((line) => !line.startsWith('GET'));

test('a release merge signed by the second server releases only on the second server', async (t) => {
  const { post, fakes } = await fixture(t);
  const result = await post({ payload: merged(), delivery: 'd-1', secret: BETA_SECRET });
  assert.equal(result.code, 202);
  assert.equal(result.status, 'released');
  assert.equal(fakes.servers.get('https://beta.example').tags.get('v1.2.0'), sha);
  assert.deepEqual(fakes.log('https://alpha.example'), []);
  assert.ok(writes(fakes.log('https://beta.example')).includes('POST /tags'));
});

test('a release merge signed by the first server for a repository bound to the second writes nowhere', async (t) => {
  const { post, fakes } = await fixture(t);
  const result = await post({ payload: merged(), delivery: 'd-2', secret: ALPHA_SECRET });
  assert.deepEqual(
    { code: result.code, status: result.status, reason: result.reason },
    { code: 202, status: 'blocked', reason: 'webhook_origin_mismatch' },
  );
  assert.deepEqual(fakes.log('https://alpha.example'), []);
  assert.deepEqual(fakes.log('https://beta.example'), []);
});

test('a release merge of a repository with no instance binding is refused and writes through no server', async (t) => {
  const { post, fakes } = await fixture(t, { bindings: new Map() });
  const result = await post({ payload: merged(), delivery: 'd-3', secret: BETA_SECRET });
  assert.deepEqual(
    { code: result.code, status: result.status, reason: result.reason },
    { code: 202, status: 'blocked', reason: 'repository_instance_missing' },
  );
  assert.deepEqual(fakes.log('https://alpha.example'), []);
  assert.deepEqual(fakes.log('https://beta.example'), []);
});

test('a delivery signed by no configured server is rejected as an invalid signature', async (t) => {
  const { post, fakes } = await fixture(t);
  const result = await post({ payload: merged(), delivery: 'd-4', secret: 'some-other-secret-0123' });
  assert.deepEqual({ code: result.code, error: result.error }, { code: 401, error: 'invalid_signature' });
  assert.deepEqual(fakes.log('https://alpha.example'), []);
  assert.deepEqual(fakes.log('https://beta.example'), []);
});

test('a repeated delivery of the same server is a duplicate, and the same id from the other server is a new delivery', async (t) => {
  const { post, fakes } = await fixture(t);
  assert.equal((await post({ payload: merged(), delivery: 'd-5', secret: BETA_SECRET })).status, 'released');
  const betaCalls = fakes.log('https://beta.example').length;
  const again = await post({ payload: merged(), delivery: 'd-5', secret: BETA_SECRET });
  assert.deepEqual({ code: again.code, status: again.status }, { code: 200, status: 'duplicate' });
  assert.equal(fakes.log('https://beta.example').length, betaCalls);
  // Same delivery id, signed by alpha: its own key, so it is refused as a mismatch and not taken for the duplicate.
  const other = await post({ payload: merged(), delivery: 'd-5', secret: ALPHA_SECRET });
  assert.equal(other.reason, 'webhook_origin_mismatch');
  assert.deepEqual(fakes.log('https://alpha.example'), []);
});

test('a non-release event of the second server starts nothing and reaches no server', async (t) => {
  const { post, fakes } = await fixture(t);
  const issue = {
    action: 'opened',
    repository: { full_name: repo },
    issue: { number: 9, title: 'T', body: 'B', labels: [] },
    sender: { login: 'marcel' },
  };
  const result = await post({ payload: issue, event: 'issues', delivery: 'd-6', secret: BETA_SECRET });
  assert.deepEqual({ code: result.code, status: result.status }, { code: 202, status: 'ignored' });
  const opened = await post({ payload: merged({ labels: [] }), delivery: 'd-7', secret: BETA_SECRET });
  assert.deepEqual({ code: opened.code, status: opened.status }, { code: 202, status: 'ignored' });
  assert.deepEqual(fakes.log('https://alpha.example'), []);
  assert.deepEqual(fakes.log('https://beta.example'), []);
});

test('a hand-over of a release on the second server is written through that server only', async (t) => {
  const { config, dispatcher, fakes } = await fixture(t);
  const access = { url: 'https://beta.example', token: 'token-beta' };
  const betaForge = createConfiguredForge({ ...config, forge: 'forgejo', forgeAccess: access }, fakes.send);
  const sent = await dispatcher.handOverTargetVia(
    access,
    betaForge,
    { repository: repo, number: 7, pullRequest: true },
    'The artifact of v1.2.0 did not appear in time.',
    { reason: 'artifact_timeout' },
  );
  assert.equal(sent, true);
  assert.ok(writes(fakes.log('https://beta.example')).some((line) => line.endsWith('/issues/7/comments')));
  assert.deepEqual(fakes.log('https://alpha.example'), []);
});

const labelled = {
  action: 'labeled',
  repository: { full_name: repo },
  label: { name: 'ai:ready' },
  issue: { number: 9, title: 'T', body: 'B', state: 'open', labels: [{ name: 'ai:ready' }], user: { login: 'marcel' } },
  sender: { login: 'marcel' },
};

test('an ordinary event signed with the flat secret is answered as with one server, whatever the list calls its servers', async (t) => {
  const one = await fixture(t, { listed: [] });
  const several = await fixture(t);
  const secret = one.config.forgejoSecret;
  const before = await one.post({ payload: labelled, event: 'issues', delivery: 'd-8', secret });
  const after = await several.post({ payload: labelled, event: 'issues', delivery: 'd-8', secret });
  assert.notEqual(before.status, 'ignored');
  assert.deepEqual(after, before);
});

test('a listed server at another address that shares the flat secret is not the flat server', async (t) => {
  const { config } = await build({});
  const { post } = await fixture(t, { betaSecret: config.forgejoSecret });
  const result = await post({ payload: labelled, event: 'issues', delivery: 'd-9', secret: config.forgejoSecret });
  assert.deepEqual({ code: result.code, status: result.status }, { code: 202, status: 'ignored' });
});

test('a list with one server releases under the instance name default, so the release state in the ledger keeps its key', async (t) => {
  const { post, config, dispatcher } = await fixture(t, {
    listed: ['alpha'],
    bindings: new Map(),
    flatUrl: 'https://alpha.example',
  });
  const result = await post({ payload: merged(), delivery: 'd-10', secret: config.forgejoSecret });
  assert.deepEqual({ code: result.code, status: result.status }, { code: 202, status: 'released' });
  const journal = new TicketJournal(dispatcher.jobs, config.dataFile + '.release-tickets');
  assert.ok(await journal.read('default', repo, 'v1.2.0', sha));
  assert.equal(await journal.read('alpha', repo, 'v1.2.0', sha), null);
});
