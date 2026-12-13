// The clone breaker: its transitions, its durable ledger record and the recovery rules. The clock is the test's, so the ten-minute window,
// the hold and the trial deadline are exercised without waiting.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobStore } from '../src/store/jobs.ts';
import {
  CLONE_BREAKER_HOLD_MS,
  CLONE_BREAKER_TRIAL_MS,
  CLONE_BREAKER_WINDOW_MS,
  CloneBreaker,
} from '../src/agent/clone-breaker.ts';
import type { CloneFailureReport } from '../src/agent/clone-breaker.ts';
import { INFRA_RETRY_DELAYS_MS } from '../src/agent/infra-failure.ts';
import { Dispatcher } from '../src/agent/dispatch.ts';
import { loadConfig } from '../src/config.ts';
import { metrics } from '../src/metrics.ts';
import { Notifier } from '../src/notify/index.ts';
import type { Notification } from '../src/notify/index.ts';
import type { CloneBreakerRecord, Fetch, Job } from '../src/types.ts';
import { ctx, env, event, fakeApi, fakeForgejo, repo, starts } from './helpers/direct.ts';

let dir: string;
let file: string;
let clock: number;
const quiet = { error() {} };

const report = (
  conversation: string,
  repository = 'owner/a',
  failureClass: CloneFailureReport['class'] = 'clone_failed',
): CloneFailureReport => ({ class: failureClass, repository, conversation });

async function loaded(): Promise<{ jobs: JobStore; breaker: CloneBreaker }> {
  const jobs = new JobStore(file, quiet);
  await jobs.load();
  return { jobs, breaker: new CloneBreaker(jobs, () => clock, quiet) };
}

async function saved(): Promise<any> {
  return JSON.parse(await readFile(file, 'utf8'));
}

// Three distinct conversations across two repositories open the breaker at `clock`.
async function trip(breaker: CloneBreaker): Promise<void> {
  await breaker.reportFailure(report('conv-1', 'owner/a'));
  await breaker.reportFailure(report('conv-2', 'owner/a'));
  await breaker.reportFailure(report('conv-3', 'owner/b', 'repository_not_found'));
  assert.equal(breaker.snapshot().state, 'open');
}

// Open, wait out the hold, claim the one trial and give it its conversation.
async function admitted(breaker: CloneBreaker): Promise<number> {
  await trip(breaker);
  clock += CLONE_BREAKER_HOLD_MS;
  assert.equal(await breaker.admitTrial('owner/a#1:ai:ready'), true);
  assert.equal(await breaker.confirmTrial('owner/a#1:ai:ready', 'conv-trial'), true);
  return clock;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-clone-breaker-'));
  file = join(dir, 'jobs.json');
  clock = 1_700_000_000_000;
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test('a new breaker is closed and lets starts through', async () => {
  const { breaker } = await loaded();
  assert.equal(breaker.holds(), false);
  assert.equal(breaker.trialReady(), false);
  assert.deepEqual(breaker.snapshot(), { state: 'closed', since: null, retry_at: null, trial_until: null });
});

test('three conversations in one repository do not open the breaker', async () => {
  const { breaker } = await loaded();
  await breaker.reportFailure(report('conv-1', 'owner/a'));
  await breaker.reportFailure(report('conv-2', 'owner/a'));
  await breaker.reportFailure(report('conv-3', 'owner/a'));
  assert.equal(breaker.state(), 'closed');
});

test('three distinct conversations across two repositories open the breaker for the whole deployment', async () => {
  const { breaker } = await loaded();
  await trip(breaker);
  const snapshot = breaker.snapshot();
  assert.equal(snapshot.state, 'open');
  assert.equal(snapshot.since, clock);
  assert.equal(snapshot.retry_at, clock + CLONE_BREAKER_HOLD_MS);
  assert.equal(breaker.holds(), true);
  assert.equal(breaker.trialReady(), false);
});

test('a replayed conversation is counted once while it is eligible', async () => {
  const { breaker } = await loaded();
  assert.equal(await breaker.reportFailure(report('conv-1', 'owner/a')), true);
  assert.equal(await breaker.reportFailure(report('conv-1', 'owner/a')), false, 'the same report changes nothing');
  await breaker.reportFailure(report('conv-2', 'owner/a'));
  assert.equal(breaker.state(), 'closed', 'a replay is not a fourth conversation');
  await breaker.reportFailure(report('conv-3', 'owner/b'));
  assert.equal(breaker.state(), 'open');
});

test('failures older than ten minutes no longer count', async () => {
  const { breaker } = await loaded();
  await breaker.reportFailure(report('conv-1', 'owner/a'));
  clock += CLONE_BREAKER_WINDOW_MS + 1;
  await breaker.reportFailure(report('conv-2', 'owner/a'));
  await breaker.reportFailure(report('conv-3', 'owner/b'));
  assert.equal(breaker.state(), 'closed', 'only two failures are inside the window');
  await breaker.reportFailure(report('conv-4', 'owner/b'));
  assert.equal(breaker.state(), 'open');
});

test('the hold passes before exactly one half-open trial can be claimed', async () => {
  const { breaker } = await loaded();
  await trip(breaker);
  clock += CLONE_BREAKER_HOLD_MS - 1;
  assert.equal(breaker.holds(), true);
  assert.equal(breaker.trialReady(), false);
  assert.equal(await breaker.admitTrial('owner/a#1:ai:ready'), false, 'no trial while the hold lasts');

  clock += 1;
  assert.equal(breaker.trialReady(), true);
  assert.equal(breaker.holds(), true, 'other starts stay held during the trial');
  assert.equal(await breaker.admitTrial('owner/a#1:ai:ready'), true);
  assert.equal(await breaker.admitTrial('owner/a#2:ai:ready'), false, 'only one trial exists');
  assert.equal(await breaker.admitTrial('owner/a#1:ai:ready'), false, 'the claim is not taken twice');
  assert.equal(breaker.snapshot().state, 'half_open');
  assert.equal(breaker.snapshot().trial_until, clock + CLONE_BREAKER_TRIAL_MS);
});

test('only the trial conversation with positive checkout evidence closes and clears the breaker', async () => {
  const { jobs, breaker } = await loaded();
  const started = await admitted(breaker);
  assert.equal(await breaker.confirmTrial('owner/a#1:ai:ready', 'conv-late'), false, 'the trial has its conversation');
  assert.equal(await breaker.settleTrial('conv-1', 'checkout'), false, 'an arbitrary conversation cannot close it');
  assert.equal(breaker.snapshot().state, 'half_open');

  assert.equal(await breaker.settleTrial('conv-trial', 'checkout'), true);
  assert.deepEqual(breaker.snapshot(), { state: 'closed', since: null, retry_at: null, trial_until: null });
  assert.equal(breaker.holds(), false);
  const record = jobs.meta.clone_breaker!;
  assert.equal(record.state, 'closed');
  assert.deepEqual(record.failures, []);
  assert.ok(record.incident > 0, 'the incident counter stays for the next incident');
  assert.equal(started, clock, 'the trial was admitted at the end of the hold');
});

test('a failed or inconclusive trial reopens for the same incident and keeps the one notification claim', async () => {
  const { breaker } = await loaded();
  await trip(breaker);
  assert.equal(await breaker.claimNotification(), true);
  assert.equal(await breaker.claimNotification(), false, 'one notification per incident');

  clock += CLONE_BREAKER_HOLD_MS;
  await breaker.admitTrial('owner/a#1:ai:ready');
  await breaker.confirmTrial('owner/a#1:ai:ready', 'conv-trial');
  assert.equal(await breaker.settleTrial('conv-trial', 'failed'), true);
  assert.equal(breaker.snapshot().state, 'open');
  assert.equal(breaker.snapshot().retry_at, clock + CLONE_BREAKER_HOLD_MS);
  assert.equal(await breaker.claimNotification(), false, 'a reopen does not notify again');

  clock += CLONE_BREAKER_HOLD_MS;
  await breaker.admitTrial('owner/a#1:ai:ready');
  await breaker.confirmTrial('owner/a#1:ai:ready', 'conv-trial-2');
  assert.equal(await breaker.settleTrial('conv-trial-2', 'inconclusive'), true);
  assert.equal(breaker.snapshot().state, 'open');
  assert.equal(await breaker.claimNotification(), false);
});

test('a trial without evidence by its deadline reopens, and time alone never closes the breaker', async () => {
  const { breaker } = await loaded();
  await trip(breaker);
  clock += CLONE_BREAKER_HOLD_MS;
  await breaker.admitTrial('owner/a#1:ai:ready');
  await breaker.confirmTrial('owner/a#1:ai:ready', 'conv-trial');

  clock += CLONE_BREAKER_TRIAL_MS;
  assert.equal(breaker.snapshot().state, 'open', 'a timed out trial is inconclusive, not a success');
  assert.equal(breaker.snapshot().trial_until, null);
  assert.equal(breaker.snapshot().retry_at, clock + CLONE_BREAKER_HOLD_MS);
  assert.equal(breaker.holds(), true);
  assert.equal(await breaker.settleTrial('conv-trial', 'checkout'), false, 'the expired trial can no longer report');

  clock += CLONE_BREAKER_HOLD_MS;
  assert.equal(breaker.trialReady(), true);
});

test('a failed start is abandoned without leaving a second trial behind', async () => {
  const { breaker } = await loaded();
  await trip(breaker);
  clock += CLONE_BREAKER_HOLD_MS;
  assert.equal(await breaker.admitTrial('owner/a#1:ai:ready'), true);
  assert.equal(await breaker.abandonTrial('owner/a#2:ai:ready'), false, 'only the owner releases its claim');
  assert.equal(await breaker.abandonTrial('owner/a#1:ai:ready'), true);
  assert.equal(breaker.snapshot().state, 'open');
  assert.equal(breaker.snapshot().trial_until, null);
  assert.equal(breaker.trialReady(), false, 'another hold begins');
  assert.equal(await breaker.admitTrial('owner/a#2:ai:ready'), false);
});

test('a confirmed clone failure from the trial itself reopens instead of counting as checkout', async () => {
  const { breaker } = await loaded();
  await admitted(breaker);
  assert.equal(await breaker.reportFailure(report('conv-trial', 'owner/a')), true);
  assert.equal(breaker.snapshot().state, 'open');
  assert.equal(breaker.snapshot().trial_until, null);
});

test('a report that is not normalized is refused', async () => {
  const { jobs, breaker } = await loaded();
  assert.equal(
    await breaker.reportFailure(report('conv-1', 'https://user:secret@forge.example/owner/a')),
    false,
    'no credential URL',
  );
  assert.equal(await breaker.reportFailure(report('conv-2', 'owner/a b')), false, 'no whitespace');
  assert.equal(await breaker.reportFailure(report('conv\n3', 'owner/a')), false, 'no control characters');
  assert.equal(
    await breaker.reportFailure({ class: 'raw clone output' as any, repository: 'owner/a', conversation: 'conv-4' }),
    false,
  );
  assert.equal(jobs.meta.clone_breaker, undefined, 'nothing reaches the ledger');
  assert.equal(breaker.state(), 'closed');
});

test('the ledger keeps only the normalized evidence and no raw output', async () => {
  const { breaker } = await loaded();
  await breaker.reportFailure({ class: 'auth_failed', repository: 'Owner/A', conversation: 'conv-1' });
  const stored = (await saved()).meta.clone_breaker;
  assert.deepEqual(stored.failures, [
    { class: 'auth_failed', repository: 'owner/a', conversation: 'conv-1', at: clock },
  ]);
  assert.deepEqual(Object.keys(stored.failures[0]).sort(), ['at', 'class', 'conversation', 'repository']);
  assert.equal(JSON.stringify(stored).includes('clone http'), false);
});

test('a trip and the notification claim are durable without any job status change', async () => {
  const { jobs, breaker } = await loaded();
  assert.equal(jobs.list().length, 0);
  await trip(breaker);
  await breaker.claimNotification();
  const stored = await saved();
  assert.deepEqual(stored.jobs, []);
  assert.equal(stored.meta.clone_breaker.state, 'open');
  assert.equal(stored.meta.clone_breaker.notified, true);
  assert.equal(stored.meta.clone_breaker.failures.length, 3);
});

test('a real store round trip keeps the hold, the claim and the admitted trial', async () => {
  const first = await loaded();
  await trip(first.breaker);
  await first.breaker.claimNotification();
  clock += CLONE_BREAKER_HOLD_MS;
  const owner = 'owner/a#1:ai:ready';
  await first.breaker.admitTrial(owner);
  await first.breaker.confirmTrial(owner, 'conv-trial');
  const until = first.breaker.snapshot().trial_until;

  const second = await loaded();
  assert.equal(await second.breaker.hydrate(), false);
  assert.deepEqual(second.breaker.snapshot(), {
    state: 'half_open',
    since: clock - CLONE_BREAKER_HOLD_MS,
    retry_at: clock,
    trial_until: until,
  });
  assert.equal(second.breaker.holds(), true);
  assert.equal(await second.breaker.claimNotification(), false, 'the claim survived the restart');

  assert.equal(await second.breaker.settleTrial('conv-trial', 'checkout'), true);
  const third = await loaded();
  assert.deepEqual(third.breaker.snapshot(), { state: 'closed', since: null, retry_at: null, trial_until: null });
});

test('an orphaned trial claim reopens on hydration and holds another trial for a full window', async () => {
  const first = await loaded();
  await trip(first.breaker);
  clock += CLONE_BREAKER_HOLD_MS;
  await first.breaker.admitTrial('owner/a#1:ai:ready');

  const second = await loaded();
  assert.equal(await second.breaker.hydrate(), true);
  assert.equal(second.breaker.snapshot().state, 'open');
  assert.equal(second.breaker.snapshot().retry_at, clock + CLONE_BREAKER_HOLD_MS);
  assert.equal(second.breaker.trialReady(), false);
  assert.equal(await second.breaker.admitTrial('owner/a#2:ai:ready'), false, 'never two trials');
  assert.equal((await saved()).meta.clone_breaker.state, 'open', 'the recovery is written at once');
});

test('an expired trial reopens on hydration instead of closing and never holds forever', async () => {
  const first = await loaded();
  await admitted(first.breaker);
  clock += CLONE_BREAKER_TRIAL_MS;

  const second = await loaded();
  assert.equal(await second.breaker.hydrate(), true);
  assert.equal(second.breaker.snapshot().state, 'open');
  assert.equal(second.breaker.snapshot().trial_until, null);
  assert.equal(second.breaker.snapshot().retry_at, clock + CLONE_BREAKER_HOLD_MS);
});

test('a corrupted trial deadline cannot hold the breaker forever', async () => {
  const first = await loaded();
  await trip(first.breaker);
  clock += CLONE_BREAKER_HOLD_MS;
  await first.breaker.admitTrial('owner/a#1:ai:ready');
  const data = await saved();
  data.meta.clone_breaker.trial.deadline = clock + 10 * 365 * 24 * 60 * 60_000;
  await writeFile(file, JSON.stringify(data));

  const second = await loaded();
  assert.equal(await second.breaker.hydrate(), true);
  assert.equal(second.breaker.snapshot().state, 'open');
  assert.equal(second.breaker.snapshot().retry_at, clock + CLONE_BREAKER_HOLD_MS);
});

test('a recovered incident needs a new trip before it notifies again', async () => {
  const { breaker } = await loaded();
  await admitted(breaker);
  await breaker.settleTrial('conv-trial', 'checkout');
  await trip(breaker);
  assert.equal(await breaker.claimNotification(), true);
  assert.equal(await breaker.claimNotification(), false);
});

test('a notification claim counts only when the ledger is written, and is retried after the ledger recovers', async () => {
  const { jobs, breaker } = await loaded();
  await trip(breaker);
  const write = jobs.write.bind(jobs);
  jobs.write = async () => {
    throw new Error('disk full');
  };
  assert.equal(await breaker.claimNotification(), false, 'no claim while the ledger cannot be written');
  jobs.write = write;
  const restarted = (await loaded()).breaker;
  assert.equal(restarted.snapshot().state, 'open');
  assert.equal(await restarted.claimNotification(), true, 'the incident is still unclaimed after a restart');
  assert.equal((await saved()).meta.clone_breaker.notified, true);
  assert.equal(await restarted.claimNotification(), false, 'claimed once per incident');
});

test('clone handbacks pause scheduling across repositories, survive restarts and recover through one trial at a time', async () => {
  metrics.reset();
  const other = 'owner/second';
  const config = loadConfig(
    env({ ALLOWED_REPOS: `${repo},${other}`, MAX_CONCURRENT: '8', MAX_CONCURRENT_PER_TIER: '8' }),
  );
  assert.equal(config.mode, 'direct');
  const calls: { method: string; path: string }[] = ctx.calls!;
  const states: Record<string, string> = ctx.states!;
  const logs: string[] = [];
  const sent: Notification[] = [];
  const logger = {
    error: (...parts: unknown[]) => {
      logs.push(parts.join(' '));
    },
  };
  const notifier = new Notifier(
    [
      {
        name: 'test',
        send: async (message) => {
          sent.push(message);
        },
      },
    ],
    ['handover'],
    () => false,
    logger,
  );
  const apiPath = (repository: string) => `/api/v1/repos/${repository}`;
  const pullLists = new Map<string, unknown[]>();
  const commentLists = new Map<string, unknown[]>();
  const badIssue = `${apiPath(repo)}/issues/11`;
  const markers = new Set<string>();
  const privateText = (kind: string) => {
    const marker = `SYNTHETIC-CLONE-STORY-${kind}`;
    markers.add(marker);
    return marker;
  };
  const iso = (at = clock) => new Date(at).toISOString();
  const clone = (body: string, login = 'openhands', at = clock) => ({
    user: { login },
    created_at: iso(at),
    body: `git clone failed: fatal: ${body}`,
  });
  const issuePath = (job: Job) => `${apiPath(job.event.repository.full_name)}/issues/${job.event.issue.number}`;
  const routes: Record<string, unknown> = { 'GET /api/v1/user': { login: 'openhands' } };
  for (const repository of [repo, other]) {
    routes[`GET ${apiPath(repository)}/pulls`] = () => pullLists.get(repository) ?? [];
    for (const number of [10, 11, 21, 22, 30, 31, 40, 41, 42, 111]) {
      const path = `${apiPath(repository)}/issues/${number}`;
      routes[`GET ${path}/dependencies`] = [];
      routes[`GET ${path}/blocks`] = path === badIssue ? [{ number: 111 }] : [];
      routes[`GET ${path}/comments`] = () => commentLists.get(path) ?? [];
      routes[`GET ${path}`] = {
        number,
        state: 'open',
        labels: [{ name: 'ai:ready' }],
        body: path === badIssue ? clone(privateText('issue-body-only')).body : '',
      };
    }
  }
  const forge = fakeForgejo(routes);
  const api = fakeApi();
  const send = ((url: Parameters<Fetch>[0], request?: Parameters<Fetch>[1]) =>
    String(url).startsWith('https://forge.example/') ? forge.send(url, request) : api(url, request)) as Fetch;
  const restart = async () => {
    const jobs = new JobStore(file, logger);
    await jobs.load();
    return new Dispatcher(config, jobs, send, logger, () => clock, notifier);
  };
  let dispatcher = await restart();
  const record = () =>
    dispatcher.jobs.meta.clone_breaker ?? ({ state: 'closed', failures: [] } as unknown as CloneBreakerRecord);
  const enqueue = async (number: number, repository = repo) => {
    const url = `https://forge.example/${repository}`;
    const accepted = await dispatcher.enqueue({
      ...event('ai:ready', number),
      source: 'forgejo',
      repository: { full_name: repository, html_url: url, clone_url: `${url}.git`, default_branch: 'main' },
      issue: {
        number,
        title: 'Fix it',
        body: '',
        comments: 0,
        html_url: `${url}/issues/${number}`,
        labels: ['ai:ready'],
      },
    });
    assert.equal(accepted.status, 'queued');
    const job = dispatcher.jobs.activeByKey(`${repository}#${number}:ai:ready`);
    assert.ok(job);
    return job;
  };
  const end = (job: Job, state = 'finished') => {
    assert.equal(job.status, 'running');
    assert.ok(job.conversation_id);
    states[job.conversation_id] = state;
  };
  const handBack = (job: Job) => {
    commentLists.set(issuePath(job), [clone(privateText(`report-${job.event.issue.number}`))]);
    end(job, 'error');
  };
  const pausedNotices = () => sent.filter(({ subject }) => /new starts are paused/i.test(subject));
  const assertTripSamples = (trips: number) => {
    const samples = metrics
      .render()
      .split('\n')
      .filter((line) => line.startsWith('forgehands_clone_breaker_transitions_total'));
    assert.ok(samples.includes(`forgehands_clone_breaker_transitions_total{from="closed",to="open"} ${trips}`));
    for (const line of samples) {
      assert.match(
        line,
        /^forgehands_clone_breaker_transitions_total\{from="(closed|open|half_open)",to="(closed|open|half_open)"\} \d+$/,
      );
    }
  };

  const retry = await enqueue(10);
  const ignored = await enqueue(11);
  await dispatcher.tick();
  clock += 1_000;
  commentLists.set(badIssue, [
    clone(privateText('stale'), 'openhands', clock - CLONE_BREAKER_WINDOW_MS - 1),
    clone(privateText('foreign-author'), 'marcel'),
    { user: { login: 'openhands' }, created_at: iso(), body: `HTTP 404 ${privateText('bare-404')}` },
  ]);
  commentLists.set(`${apiPath(repo)}/issues/111`, [clone(`${repo}#111 ${privateText('unrelated-ticket')}`)]);
  end(ignored);
  await dispatcher.tick();
  assert.equal(ignored.status, 'done');
  for (const path of [badIssue, `${badIssue}/comments`, `${apiPath(repo)}/issues/111/comments`]) {
    assert.ok(
      forge.calls.some((call) => call.method === 'GET' && call.path === path),
      `checked ${path}`,
    );
  }
  assert.deepEqual(record().failures, [], 'none of the stale, untrusted or unrelated evidence counts');

  // Replay the same terminal conversation as if completion had to be processed again.
  const original = { started: retry.started, conversation_id: retry.conversation_id };
  const attempts = retry.attempts;
  handBack(retry);
  await dispatcher.tick();
  assert.equal(retry.status, 'queued');
  assert.equal(retry.attempts, attempts);
  assert.equal(retry.next_try, clock + INFRA_RETRY_DELAYS_MS[0]);
  assert.equal(record().state, 'closed');
  assert.equal(record().failures.length, 1);
  Object.assign(retry, original, {
    infra_retry: undefined,
    infra_kind: undefined,
    infra_failures: undefined,
    status: 'running',
  });
  await dispatcher.tick();
  assert.deepEqual(
    record().failures.map(({ conversation }) => conversation),
    [original.conversation_id],
  );
  const firstFailureAt = record().failures[0].at;
  const beforeRetry = starts().length;
  clock = firstFailureAt + INFRA_RETRY_DELAYS_MS[0] - 1;
  await dispatcher.tick();
  assert.equal(starts().length, beforeRetry, 'the retry does not start early');
  clock += 1;
  await dispatcher.tick();
  assert.equal(starts().length, beforeRetry + 1);
  assert.equal(retry.status, 'running');
  assert.notEqual(retry.conversation_id, original.conversation_id);

  // The retry delay equals the inclusive failure window. Keep the clock at the deadline so the first report still counts.
  const first = [await enqueue(21), await enqueue(22, other)];
  await dispatcher.tick();
  const conversations = [original.conversation_id, ...first.map(({ conversation_id }) => conversation_id)];
  for (const [index, job] of first.entries()) {
    handBack(job);
    await dispatcher.tick();
    assert.equal(record().failures.length, index + 2);
    assert.equal(record().state, index === 0 ? 'closed' : 'open');
  }
  assert.deepEqual(
    record().failures.map(({ conversation }) => conversation),
    conversations,
  );
  assert.deepEqual(new Set(record().failures.map(({ repository }) => repository)), new Set([repo, other]));
  const incident = record().incident;
  assert.equal(pausedNotices().length, 1);
  assert.match(pausedNotices()[0].text, /resume after one successful trial/i);
  assertTripSamples(1);

  const held = [await enqueue(30), await enqueue(31, other)];
  const queuedBefore = held.map((job) => ({ id: job.id, attempts: job.attempts, labels: [...job.event.issue.labels] }));
  const beforeHold = starts().length;
  const holdDeadline = clock + CLONE_BREAKER_HOLD_MS;
  const assertHeld = async () => {
    const beforePoll = calls.length;
    const beforeForge = forge.calls.length;
    await dispatcher.tick();
    assert.equal(record().state, 'open');
    assert.equal(record().incident, incident);
    assert.equal(record().retry_at, holdDeadline);
    assert.equal(record().notified, true);
    assert.equal(pausedNotices().length, 1);
    assert.equal(starts().length, beforeHold);
    for (const { id, attempts, labels } of queuedBefore) {
      const job = dispatcher.jobs.list('queued').find((job) => job.id === id);
      assert.ok(job);
      assert.equal(job.attempts, attempts);
      assert.deepEqual(job.event.issue.labels, labels);
    }
    assert.ok(
      calls
        .slice(beforePoll)
        .some((call) => call.method === 'GET' && call.path === `/api/conversations/${retry.conversation_id}`),
      'running work is still polled',
    );
    assert.ok(
      forge.calls.slice(beforeForge).every((call) => call.method === 'GET'),
      'the hold does not write to the forge',
    );
  };
  await assertHeld();
  dispatcher = await restart();
  clock = holdDeadline - 1;
  await assertHeld();

  const nextTrial = async () => {
    const before = starts().length;
    clock = record().retry_at!;
    await dispatcher.tick();
    await dispatcher.tick();
    assert.equal(starts().length, before + 1, 'only one trial is admitted');
    assert.equal(record().state, 'half_open');
    const trial = dispatcher.jobs.list('running').find((job) => job.id === record().trial?.owner);
    assert.ok(trial);
    assert.equal(record().trial?.conversation, trial.conversation_id);
    return trial;
  };
  const failedTrial = await nextTrial();
  const waiting = held.find(({ id }) => id !== failedTrial.id);
  assert.ok(waiting);
  const assertWaiting = () =>
    assert.ok(
      dispatcher.jobs.list('queued').some(({ id }) => id === waiting.id),
      'a second eligible job waits for the trial',
    );
  assertWaiting();
  const claim = { ...record().trial };
  dispatcher = await restart();
  await dispatcher.tick();
  assert.equal(record().state, 'half_open');
  assert.deepEqual(record().trial, claim, 'the confirmed trial still owns the slot after restart');
  assert.equal(record().notified, true);
  assert.equal(starts().length, beforeHold + 1);
  assertWaiting();
  const recoveredTrial = dispatcher.jobs.list('running').find((job) => job.id === failedTrial.id);
  assert.ok(recoveredTrial);
  clock += 1_000;
  commentLists.set(issuePath(recoveredTrial), [
    {
      user: { login: 'openhands' },
      created_at: iso(),
      body: `No checkout evidence. ${privateText('inconclusive-trial')}`,
    },
  ]);
  end(recoveredTrial);
  await dispatcher.tick();
  assert.equal(record().state, 'open');
  assert.equal(record().incident, incident);
  assert.equal(record().retry_at, clock + CLONE_BREAKER_HOLD_MS);
  assert.equal(record().trial, null);
  assert.equal(pausedNotices().length, 1);

  const successfulTrial = await nextTrial();
  const { repository, issue } = successfulTrial.event;
  clock += 1_000;
  pullLists.set(repository.full_name, [
    {
      number: 100 + issue.number,
      state: 'open',
      updated_at: iso(),
      user: { login: 'openhands' },
      head: { ref: `ai/issue-${issue.number}`, sha: 'cafe0000', repo: { full_name: repository.full_name } },
    },
  ]);
  end(successfulTrial);
  await dispatcher.tick();
  assert.equal(successfulTrial.status, 'done');
  assert.equal(record().state, 'closed');
  assert.deepEqual(record().failures, []);
  assert.equal(pausedNotices().length, 1);
  assertTripSamples(1);

  const later = [await enqueue(40), await enqueue(41), await enqueue(42, other)];
  await dispatcher.tick();
  for (const [index, job] of later.entries()) {
    handBack(job);
    await dispatcher.tick();
    assert.equal(record().failures.length, index + 1);
    assert.equal(record().state, index < 2 ? 'closed' : 'open');
    assert.equal(pausedNotices().length, index < 2 ? 1 : 2);
  }
  assert.equal(record().incident, incident + 1);
  assertTripSamples(2);
  const ledger = await readFile(file, 'utf8');
  for (const marker of markers) {
    assert.ok(!logs.join('\n').includes(marker), 'logs do not retain report text');
    assert.ok(!ledger.includes(marker), 'ledger does not retain report text');
    assert.ok(!JSON.stringify(pausedNotices()).includes(marker), 'notifications do not repeat report text');
  }
});
