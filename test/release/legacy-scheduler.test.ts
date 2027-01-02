import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Scheduler, type SchedulerHost } from '#src/agent/scheduler.js';
import { parseRepositoryCredentials } from '#src/runtime/config/repository-credentials.js';
import { readLegacySchedulerOptions } from '#src/release/legacy-scheduler.js';
import { JobStore } from '#src/store/jobs.js';
import type { DirectConfig, Job } from '#src/types.js';

const repo = 'group/project',
  label = 'ai:release',
  now = 1760000000000;
const source = 'a'.repeat(40),
  baseline = 'b'.repeat(40);
const options = {
  endpoint: 'https://isolated.example/',
  apiKey: 'isolated-test-key-not-forwarded',
  profile: '6535c8b7-449a-4a14-9ee5-08f40328a951',
  repository: repo,
  from: now - 60_000,
  deploymentIsolationConfirmed: true,
};
const policy = {
  forge: 'gitlab',
  allowedRepos: new Set([repo]),
  releaseAllowedSenders: new Set(['operator']),
  releaseRepos: new Map([[repo, { tagPattern: 'rel-{version}', prereleaseIdentifier: 'rc' }]]),
  routes: new Map([[label, { kind: 'release' }]]),
  holdLabel: 'ai:hold',
  blockedLabel: 'ai:blocked',
  operatorLabel: 'ai:operator',
  forgeAccess: { url: 'https://gitlab.example', token: 'test-forge' },
  allowedSenders: null,
  maxConcurrent: 2,
  maxConcurrentPerTier: 2,
  maxRunsPerHour: 10,
  dryRun: false,
  dryRunRepos: new Set<string>(),
} as unknown as DirectConfig;

test('startup requires explicit attestation, a separate endpoint and a separate credential', () => {
  const env = {
    GITLAB_RELEASE_PREPARATION_ISOLATED: '1',
    GITLAB_RELEASE_PREPARATION_URL: options.endpoint,
    GITLAB_RELEASE_PREPARATION_PROFILE: options.profile,
    GITLAB_RELEASE_PREPARATION_REPO: repo,
    GITLAB_RELEASE_PREPARATION_FROM: new Date(options.from).toISOString(),
  };
  const secrets = { GITLAB_RELEASE_PREPARATION_KEY: options.apiKey };
  const normal = {
    url: 'https://normal.example/worker',
    key: 'ordinary',
    forgeUrl: 'https://gitlab.example',
    forwarded: {},
  };
  assert.deepEqual(readLegacySchedulerOptions(env, secrets, policy, normal), options);
  assert.equal(readLegacySchedulerOptions({}, secrets, policy, normal), undefined);
  for (const bad of [
    { ...normal, url: 'http://isolated.example:8000' },
    { ...normal, key: options.apiKey },
    { ...normal, forwarded: { COPY: options.apiKey } },
  ])
    assert.throws(() => readLegacySchedulerOptions(env, secrets, policy, bad), /Invalid isolated GitLab/);
  assert.throws(() =>
    readLegacySchedulerOptions({ ...env, GITLAB_RELEASE_PREPARATION_FROM: 'bad' }, secrets, policy, normal),
  );
});

async function fixture(t: TestContext, lostResponse = false) {
  const temp = await mkdtemp(join(tmpdir(), 'fh-legacy-scheduler-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const dataFile = join(temp, 'jobs');
  const directory = dataFile + '.legacy-release-preparation';
  await mkdir(directory, { mode: 0o700 });
  const job = {
    id: 'release-job',
    key: repo + '#42:' + label,
    status: 'queued',
    label,
    created: now - 1000,
    heldRelease: true,
    releaseAuthorization: { repository: repo, issue: 42, label, login: 'operator', deliveryId: 'native-d1' },
    event: {
      source: 'gitlab',
      type: 'issues.labeled',
      label,
      sender: { login: 'operator' },
      repository: { full_name: repo },
      issue: { number: 42, labels: [label], title: 'Release patch', body: 'Private ticket' },
    },
  } as Job;
  let time = now;
  const meta: { control?: Record<string, { action: string }> } = {};
  const request = { posts: 0, polls: 0, scope: '', running: false };
  const host = {
    config: { ...policy, dataFile, legacyReleasePreparation: options },
    jobs: { meta, list: (status?: string) => (!status || status === job.status ? [job] : []) },
    forge: {
      kind: 'gitlab',
      getReleaseIssue: async () => ({
        number: 42,
        state: 'open',
        title: 'Release patch',
        body: '',
        labels: [{ name: label }],
      }),
      releaseDependencies: async () => [],
      listTags: async () => ['rel-1.6.1'],
      readVerifiedReleaseRange: async () => ({
        baselineTag: 'rel-1.6.1',
        baseline,
        source,
        changes: [{ sha: source, subject: 'Fix draft' }],
      }),
    },
    api: () => {
      throw new Error('ordinary OpenHands cannot be called');
    },
    send: async (target: URL, init: RequestInit) => {
      assert.equal(target.origin, 'https://isolated.example');
      assert.equal(new Headers(init.headers).get('X-Session-API-Key'), options.apiKey);
      if (init.method === 'POST') {
        request.posts++;
        if (lostResponse) throw new Error('response lost');
        const body = JSON.parse(String(init.body));
        assert.deepEqual(body.secrets, {});
        assert.doesNotMatch(String(init.body), /Private ticket|test-forge/);
        request.scope = JSON.parse(body.initial_message.content[0].text.split('\n').at(-1)).scopeDigest;
        return Response.json({ id: 'isolated-one' });
      }
      request.polls++;
      if (!target.search)
        return Response.json({ id: 'isolated-one', execution_status: request.running ? 'running' : 'finished' });
      const draft = {
        status: 'prepared',
        scopeDigest: request.scope,
        source,
        baseline,
        version: '1.6.2',
        changes: [{ sha: source, disposition: 'fixed', summary: 'Fix draft.' }],
      };
      return Response.json({
        items: [
          {
            kind: 'MessageEvent',
            source: 'agent',
            llm_message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify(draft) }] },
          },
        ],
        next_page_id: null,
      });
    },
    now: () => time,
    cloneBreaker: { wouldBlock: () => false },
    workspace: { holding: false },
    effectiveRoute: () => ({ route: { tier: 'test', maxConcurrent: null } }),
    providerBreaker: { canStart: () => true },
  } as unknown as SchedulerHost;
  return {
    host,
    directory,
    request,
    meta,
    job,
    start: async (delta = 0, row = job) => {
      time += delta;
      return new Scheduler(host).startJob(row, time);
    },
  };
}

test('scheduler keeps a release held, resumes the isolated result after restart, and stores one private draft', async (t) => {
  const f = await fixture(t);
  assert.equal(await f.start(), true);
  assert.equal(f.request.posts, 1);
  assert.equal(f.job.status, 'queued');
  assert.equal(f.job.conversation_id, undefined);
  assert.equal(await f.start(10_000), false);
  assert.equal(await f.start(21_000), true);
  assert.equal(f.job.legacyReleasePrepared, true);
  assert.equal(f.request.posts, 1);
  assert.equal(f.request.polls, 2);
  assert.equal(await f.start(60_000), false);
  const files = (await readdir(f.directory)).filter((name) => name.startsWith('draft-'));
  assert.equal(files.length, 1);
  const receipt = JSON.parse(await readFile(join(f.directory, files[0]), 'utf8'));
  assert.deepEqual([receipt.repository, receipt.issue, receipt.draft.source], [repo, 42, source]);
});

test('an enrolled repository without an instance binding still prepares and reconciles its isolated release', async (t) => {
  const f = await fixture(t);
  f.host.config.repositoryCredentials = parseRepositoryCredentials(
    { [repo]: { worker: 'WORKER_TOKEN' } },
    { WORKER_TOKEN: 'canary-worker-token' },
    new Map(),
  );
  f.host.config.repositoryInstanceRouting = { bindings: new Map(), instances: new Map() };
  assert.equal(await f.start(), true);
  assert.equal(f.request.posts, 1);
  assert.equal(f.job.status, 'queued');
  assert.equal(f.job.conversation_id, undefined);
  assert.equal(await f.start(10_000), false);
  assert.equal(await f.start(21_000), true);
  assert.equal(f.job.legacyReleasePrepared, true);
  assert.equal(f.request.posts, 1);
  assert.equal(f.request.polls, 2);
  const files = (await readdir(f.directory)).filter((name) => name.startsWith('draft-'));
  assert.equal(files.length, 1);
});

test('disabled, paused, pre-cutoff, or removed rows never reach the isolated or ordinary worker', async (t) => {
  const f = await fixture(t);
  f.host.config.legacyReleasePreparation = undefined;
  assert.equal(await f.start(), false);
  f.host.config.legacyReleasePreparation = options;
  f.meta.control = { global: { action: 'drain' } };
  assert.equal(await f.start(), false);
  f.meta.control = undefined;
  const created = f.job.created;
  f.job.created = options.from;
  assert.equal(await f.start(), false);
  f.job.created = created;
  f.job.status = 'done';
  assert.equal(await f.start(), false);
  assert.equal(f.request.posts, 0);
});

test('a lost start response is never posted again, even across a restart or endpoint change', async (t) => {
  const f = await fixture(t, true);
  assert.equal(await f.start(), true);
  f.host.config.legacyReleasePreparation = { ...options, endpoint: 'https://other.example/' };
  assert.equal(f.job.legacyReleaseStop, 'start_unconfirmed');
  assert.equal(await f.start(61_000), false);
  assert.equal(f.request.posts, 1);
  assert.equal(f.request.polls, 0);
  assert.equal(f.job.status, 'queued');
  assert.equal(f.job.conversation_id, undefined);
});

test('the third unreadable GitLab result stops, survives real ledger reload, and preserves the reservation', async (t) => {
  const f = await fixture(t);
  let reads = 0;
  f.host.forge.listTags = async () => {
    reads++;
    throw new Error('test: do not surface sensitive upstream text');
  };
  const path = f.host.config.dataFile;
  const store = new JobStore(path);
  const old = store.add(f.job);
  f.host.jobs = store;
  assert.equal(await f.start(0, old), true);
  assert.equal(await f.start(60_000, old), true);
  await store.persist(now + 60_000);
  const fresh = new JobStore(path);
  await fresh.load(now + 60_000);
  const row = fresh.list('queued')[0];
  f.host.jobs = fresh;
  assert.equal(row.legacyReleaseChecks, 2);
  assert.equal(await f.start(60_000, row), true);
  assert.equal(row.legacyReleaseStop, 'read_limit');
  assert.equal(row.heldRelease, true);
  assert.equal(row.conversation_id, undefined);
  await fresh.persist(now + 120_000);
  const again = new JobStore(path);
  await again.load(now + 120_000);
  f.host.jobs = again;
  assert.equal(await f.start(3600_000, again.list('queued')[0]), false);
  assert.equal(reads, 3);
  assert.equal(f.request.posts, 0);
});

test('open dependencies do not spend retries, and a stuck isolated run never triggers a second start', async (t) => {
  const f = await fixture(t);
  f.host.forge.releaseDependencies = async () => [{ state: 'open' }];
  for (let i = 0; i < 4; i++) assert.equal(await f.start(60_000), true);
  assert.equal(f.job.legacyReleaseChecks, undefined);
  assert.equal(f.request.posts, 0);
  f.host.forge.releaseDependencies = async () => [];
  f.request.running = true;
  assert.equal(await f.start(60_000), true);
  for (let i = 0; i < 9; i++) assert.equal(await f.start(30_000), true);
  assert.equal(f.job.legacyReleaseStop, 'poll_limit');
  assert.equal(f.job.status, 'queued');
  assert.equal(await f.start(60_000), false);
  assert.deepEqual([f.request.posts, f.request.polls], [1, 9]);
});
