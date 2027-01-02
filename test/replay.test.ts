// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// Replay tests: seeded random sequences of forge events, ended conversations, ticks and restarts are run against the real dispatcher in a tiny
// world (test/helpers/world.ts), and invariants are checked after every step. A failure prints its seed and steps; FUZZ_SEED=<n> replays one
// seed, FUZZ_SEEDS=<n> runs more of them.

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { buildPrompt } from '#src/agent/prompt.js';
import { loadConfig } from '#src/config.js';
import { Notifier } from '#src/notify/index.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { createApp } from '#src/server/app.js';
import { DeliveryStore } from '#src/store/deliveries.js';
import { ACTIVE, JobStore } from '#src/store/jobs.js';
import { prng } from './helpers/prng.ts';
import { createWorld, poster, REPO } from './helpers/world.ts';

const PLANNER = '11111111-1111-4111-8111-111111111111';
const WORKER = '22222222-2222-4222-8222-222222222222';
const CHANGES = '33333333-3333-4333-8333-333333333333';
const REVIEWER = '44444444-4444-4444-8444-444444444444';
const SECURITY = '55555555-5555-4555-8555-555555555555';
const HOLD_MINUTES = 30;
// What an agent's push may change: plain code, a protected path that two keys may merge, or one that always needs the human.
const FILES = {
  plain: (n) => ['src/issue-' + n + '.ts'],
  twoKeys: (n) => ['src/issue-' + n + '.ts', 'infra/tests/' + n + '.yaml'],
  human: (n) => ['infra/deploy-' + n + '.yaml'],
};
const DENY = (file) => file.startsWith('infra/');
const TWO_KEYS = (file) => file.startsWith('infra/tests/');
const SECURITY_LOGIN = 'security-bot';
const MINUTE = 60000;
// Issues 1 to 3 are tickets and may become epics; 4 to 6 are the sub-issues a planner creates.
const ISSUES = 6;
const TICKETS = 3;
const STEPS = 40;
const SECRET = 'forgejo-test-secret-long-enough';
const VERDICT = (ok) =>
  (ok ? 'Verdict: OK\n' : 'Verdict: NOT OK\n') +
  'Evidence: the criterion is checked at src/a.ts line 12, bash validate.sh exits 0. '.repeat(8);
const quiet = { error() {} };
let dir;

// Issue routes, rounds on the pull request, CI fix rounds and the review of a green commit, and merges of approved pull requests.
// Odd seeds run with native reviews as the verdict (VERDICT_SOURCE=review, a reviewer user of its own), even seeds with comments and labels.
const modeOf = (seed) => (Number(String(seed).replace(/\D/g, '')) % 2 === 1 ? 'review' : 'comment');
const REVIEWER_LOGIN = 'reviewer-bot';
const env = (file, mode = 'comment') => ({
  FORGE_WEBHOOK_SECRET: SECRET,
  OPENHANDS_API_URL: 'http://openhands:8000/',
  OPENHANDS_API_KEY: 'k'.repeat(24),
  TICKET_PREFLIGHT: '0',
  ALLOWED_REPOS: REPO,
  HUMAN_LOGIN: 'marcel',
  LABEL_ROUTES: JSON.stringify({
    'ai:plan': { profile: PLANNER, tier: 'strong' },
    'ai:ready': { profile: WORKER, tier: 'free' },
    'ai:changes': { profile: CHANGES, tier: 'free', on: 'pull_request' },
    'ci:failure': { profile: CHANGES, tier: 'free', on: 'ci_failure' },
    'ci:success': {
      profile: REVIEWER,
      tier: 'strong',
      on: 'ci_success',
      ...(mode === 'review' ? { forgejo_token_secret: 'REVIEWER_TOKEN' } : {}),
    },
    'sensitive:review': {
      profile: SECURITY,
      tier: 'strong',
      on: 'sensitive_review',
      forgejo_token_secret: 'SECURITY_TOKEN',
    },
    'epic:done': { profile: REVIEWER, tier: 'strong', on: 'epic_done' },
    'main:red': { profile: CHANGES, tier: 'free', on: 'main_red' },
  }),
  // Two keys: infra/tests/** merges with the security review's OK, after a hold; any other infra file needs the human.
  MERGE_POLICY: JSON.stringify({ [REPO]: { deny: ['infra/**'], two_keys: ['infra/tests/**'] } }),
  SECURITY_REVIEWERS: SECURITY_LOGIN,
  AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL,SECURITY_TOKEN' + (mode === 'review' ? ',REVIEWER_TOKEN' : ''),
  ...(mode === 'review' ? { VERDICT_SOURCE: 'review', REVIEWER_TOKEN: 'reviewer-token-value' } : {}),
  // Dependency bot pull requests: renovate's branches renovate/..., one fix round on a red commit.
  BOT_AUTHORS: 'renovate',
  BOT_BRANCH_PREFIXES: 'renovate/',
  BOT_FIX_ROUNDS: '1',
  SECURITY_TOKEN: 'security-token-value',
  TWO_KEYS_HOLD_MINUTES: String(HOLD_MINUTES),
  APPROVAL_GRACE_SECONDS: '0',
  REVIEW_SWEEP_MINUTES: '30',
  STUCK_PR_MINUTES: '120',
  MAX_CONCURRENT_PER_TIER: '1',
  ERROR_RETRIES: '1',
  FORGE_TOKEN: 'tok-secret-value',
  FORGE_URL: 'https://forge.example',
  DATA_FILE: file + '.deliveries.json',
});

// The seeds a run tries: FUZZ_SEED replays one, FUZZ_SEEDS sets how many (a handful by default, so that npm test stays fast), and FUZZ_OFFSET
// shifts them, so that the nightly run looks at other seeds each night.
// The world clock starts at the time of the test run (one value for every harness): the ledger drops attempt records older than 30 days
// by the wall clock when it is loaded, so a fixed date in the past would lose them at a restart.
const START = Math.floor(Date.now() / 60_000) * 60_000;
// Reopened ticket reclosed on push; push cleanup raced the replay clock; closed epic left an archived waiting job.
const REGRESSION_SEEDS = [951388661, 1109103465, 2791415825];
function seeds() {
  if (process.env.FUZZ_SEED) return [Number(process.env.FUZZ_SEED)];
  const count = Number(process.env.FUZZ_SEEDS || 8);
  const offset = Number(process.env.FUZZ_OFFSET || 0);
  return [...Array.from({ length: count }, (_, index) => 1 + (index + offset) * 7919), ...REGRESSION_SEEDS];
}

// One step of a sequence: what a human, an agent, CI or the forge does, a conversation that ends, time that passes, or (with restarts)
// ForgeHands restarting.
function steps(seed, restarts) {
  const random = prng(seed);
  const mode = modeOf(seed);
  const list = [];
  for (let index = 0; index < STEPS; index += 1) {
    const number = random.next() < 0.75 ? 1 + random.int(TICKETS) : 1 + TICKETS + random.int(ISSUES - TICKETS);
    const roll = random.next();
    if (roll < 0.14) list.push({ kind: 'label', number, label: random.pick(['ai:ready', 'ai:ready', 'ai:plan']) });
    else if (roll < 0.19) list.push({ kind: 'comment', number });
    else if (roll < 0.24) list.push({ kind: 'close', number, by: 'human' });
    else if (roll < 0.27) list.push({ kind: 'reopen', number });
    else if (roll < 0.35)
      list.push({ kind: 'push', number, files: random.pick(['plain', 'plain', 'twoKeys', 'twoKeys', 'human']) });
    else if (roll < 0.43) list.push({ kind: 'ci', number, outcome: random.pick(['success', 'success', 'failure']) });
    else if (roll < 0.48) list.push({ kind: 'verdict', number, ok: random.next() < 0.7 });
    else if (roll < 0.52) list.push({ kind: 'approve', number });
    else if (roll < 0.55) list.push({ kind: 'changes', number });
    else if (roll < 0.57) list.push({ kind: 'closePull', number });
    else if (roll < 0.6) list.push({ kind: 'ship', number, main: random.pick(['success', 'failure', 'none']) });
    else if (roll < 0.63) list.push({ kind: 'security', number, ok: random.next() < 0.8 });
    else if (roll < 0.65) list.push({ kind: 'hold', number, on: random.next() < 0.6 });
    else if (roll < 0.67) list.push({ kind: 'plan', number: 1 + random.int(TICKETS) });
    else if (roll < 0.69) list.push({ kind: 'epicVerdict', number: 1 + random.int(TICKETS), ok: random.next() < 0.6 });
    else if (roll < 0.71) list.push({ kind: 'mainCi', outcome: random.pick(['success', 'failure', 'failure']) });
    else if (roll < 0.73) list.push({ kind: 'revertPush' });
    else if (roll < 0.77) list.push({ kind: 'endReruns', green: random.next() < 0.4 });
    else if (roll < 0.79) list.push({ kind: 'botPush', k: 1 + random.int(2) });
    else if (roll < 0.81)
      list.push({ kind: 'botCi', k: 1 + random.int(2), outcome: random.pick(['success', 'success', 'failure']) });
    else if (roll < 0.82) list.push({ kind: 'botShip', k: 1 + random.int(2) });
    else if (mode === 'review' && roll < 0.85) list.push({ kind: 'review', number, approve: random.next() < 0.6 });
    else if (roll < 0.72)
      list.push({
        kind: 'end',
        pick: random.int(1000),
        state: random.pick(['finished', 'finished', 'error', 'stuck', 'max_iterations']),
      });
    else if (restarts && roll < 0.78) list.push({ kind: 'restart' });
    else list.push({ kind: 'tick', minutes: random.pick([1, 5, 30, 240]) });
  }
  return list;
}

// A run of ForgeHands over one sequence. `clock` and the world live across restarts; the store, the dispatcher and the app are built again from
// the files. Events reach ForgeHands as signed webhooks through the real app, as Forgejo sends them.
async function harness(file, mode = 'comment', extra = {}, transport = (send) => send) {
  const state = { clock: START };
  const world = createWorld(ISSUES, () => state.clock);
  const config = loadConfig({ ...env(file, mode), ...extra });
  const send = transport(world.send);
  const boot = async () => {
    if (state.server) await new Promise((resolve) => state.server.close(resolve));
    state.jobs = new JobStore(file, quiet);
    await state.jobs.load();
    const notifier = new Notifier(
      [],
      [],
      () => false,
      quiet,
      () => {},
    );
    state.dispatcher = createDispatcher(config, state.jobs, send, quiet, () => state.clock, notifier);
    state.server = createApp(config, new DeliveryStore(config.dataFile), send, quiet, state.dispatcher);
    await new Promise((resolve) => state.server.listen(0, '127.0.0.1', resolve));
    // Default-branch push cleanup outlives the webhook response and is not part of dispatcher.current.
    // Finish it before the replay advances its fake clock or changes the fake forge state.
    const pendingPushCleanup = new Set();
    const closeMergedTickets = state.dispatcher.closeMergedTickets.bind(state.dispatcher);
    state.dispatcher.closeMergedTickets = (event) => {
      const pending = closeMergedTickets(event).finally(() => pendingPushCleanup.delete(pending));
      pendingPushCleanup.add(pending);
      return pending;
    };
    const post = poster(world, 'http://127.0.0.1:' + state.server.address().port + '/webhooks/forgejo', SECRET);
    state.post = async (...args) => {
      const response = await post(...args);
      await Promise.allSettled(pendingPushCleanup);
      // A pass the webhook started reads the fake clock when it audits: finish it before a step advances the clock again.
      while (state.dispatcher.currentPass()) await state.dispatcher.currentPass()!.catch(() => {});
      return response;
    };
  };
  await boot();
  const drain = async () => {
    while (state.dispatcher.currentPass()) await state.dispatcher.currentPass()!.catch(() => {});
  };
  const apply = async (step) => {
    const issue = world.issues[step.number];
    const pr = step.number ? world.pullOf(step.number) : undefined;
    if (step.kind === 'label') {
      issue.labels.add(step.label);
      if (issue.state === 'open') await state.post(world.labelHook(step.number));
    } else if (step.kind === 'comment') {
      if (issue.state !== 'open') return;
      world.comments += 1;
      const comment = {
        id: world.comments,
        created_at: new Date(state.clock).toISOString(),
        user: { login: 'marcel' },
        body: 'please go on',
      };
      issue.comments.push(comment);
      await state.post(world.commentHook(step.number, comment));
    } else if (step.kind === 'close') {
      // A person closes tickets, not epics: an epic is closed by its review (epicVerdict), and at the end of a sequence.
      if (
        issue.state !== 'open' ||
        (step.by === 'human' && world.deps[step.number]) ||
        (world.deps[step.number] ?? []).some((n) => world.issues[n].state === 'open')
      )
        return;
      issue.state = 'closed';
      await state.post(world.closeHook(step.number));
    } else if (step.kind === 'reopen') {
      issue.state = 'open';
    } else if (step.kind === 'push') {
      // The agent of the issue pushes its branch: only while the issue is open, as an agent works on open tickets.
      if (issue.state === 'open') world.push(step.number, FILES[step.files ?? 'plain'](step.number));
    } else if (step.kind === 'ci') {
      if (!pr) return;
      world.statuses[pr.head] = step.outcome;
      await state.post(world.ciHook(pr, step.outcome));
    } else if (step.kind === 'verdict') {
      if (!pr) return;
      world.comments += 1;
      pr.comments.push({
        id: world.comments,
        created_at: new Date(state.clock).toISOString(),
        user: { login: 'openhands' },
        body: VERDICT(step.ok),
      });
    } else if (step.kind === 'approve' || step.kind === 'changes') {
      if (!pr) return;
      pr.labels.add(step.kind === 'approve' ? 'ai:approved' : 'ai:changes');
      await state.post(world.pullLabelHook(pr));
    } else if (step.kind === 'review') {
      // The reviewer user's native review of the head commit (review mode).
      const target = step.pr ? world.pulls[step.pr] : pr;
      if (!target || target.state !== 'open') return;
      await state.post(world.review(target, REVIEWER_LOGIN, step.approve, VERDICT(step.approve)));
    } else if (step.kind === 'botPush') {
      world.pushBot(step.k);
    } else if (step.kind === 'botCi' || step.kind === 'botShip') {
      const bot = Object.values(world.pulls).find(
        (entry) => entry.branch === 'renovate/dep-' + step.k && entry.state === 'open',
      );
      if (!bot) return;
      if (step.kind === 'botCi') {
        world.statuses[bot.head] = step.outcome;
        await state.post(world.ciHook(bot, step.outcome));
        return;
      }
      // The happy path of a bot's pull request: green, an OK verdict, approved (by label, or by a native review in review mode).
      world.statuses[bot.head] = 'success';
      await state.post(world.ciHook(bot, 'success'));
      // The pass the webhook started in the background stamps its audit event with the clock: it ends before the clock moves on.
      await drain();
      state.clock += MINUTE;
      world.comments += 1;
      bot.comments.push({
        id: world.comments,
        created_at: new Date(state.clock).toISOString(),
        user: { login: 'openhands' },
        body: VERDICT(true),
      });
      if (mode === 'review') await apply({ kind: 'review', pr: bot.number, approve: true });
      else {
        bot.labels.add('ai:approved');
        await state.post(world.pullLabelHook(bot));
      }
    } else if (step.kind === 'ship') {
      // The happy path in one step: CI turns the head green, the reviewer writes OK and approves.
      if (!pr) return;
      await apply({ kind: 'ci', number: step.number, outcome: 'success' });
      await drain();
      state.clock += MINUTE;
      await apply({ kind: 'verdict', number: step.number, ok: true });
      if (pr.files.some(DENY)) await apply({ kind: 'security', number: step.number, ok: true });
      if (mode === 'review') await apply({ kind: 'review', number: step.number, approve: true });
      else await apply({ kind: 'approve', number: step.number });
      // A merge is a push to the default branch, and CI runs on it.
      if (pr.merged && step.main && step.main !== 'none') {
        await drain();
        state.clock += MINUTE;
        await apply({ kind: 'mainCi', outcome: step.main });
      }
    } else if (step.kind === 'security') {
      // The security reviewer's comment on the head commit (its own forge user, see SECURITY_REVIEWERS).
      if (!pr) return;
      world.comments += 1;
      pr.comments.push({
        id: world.comments,
        created_at: new Date(state.clock).toISOString(),
        user: { login: SECURITY_LOGIN },
        body:
          '## Security review: ' +
          (step.ok ? 'OK' : 'CONCERNS') +
          '\nCommit ' +
          pr.head.slice(0, 8) +
          ': ' +
          'the changed paths were read line by line. '.repeat(6),
      });
    } else if (step.kind === 'hold') {
      // The operator puts HOLD_LABEL on the pull request, or takes it off.
      if (!pr) return;
      if (step.on) pr.labels.add('ai:hold');
      else pr.labels.delete('ai:hold');
      world.history.push({ at: state.clock, pr: pr.number, what: step.on ? 'hold' : 'unhold' });
      await state.post(world.pullLabelHook(pr));
    } else if (step.kind === 'plan') {
      // The planner of an open ticket labelled ai:plan creates its sub-issues: they depend-block the ticket (now an epic) and get ai:ready.
      if (issue.state !== 'open' || !issue.labels.has('ai:plan') || world.deps[step.number]) return;
      const free = [4, 5, 6].filter(
        (n) => !Object.values(world.deps).some((list) => list.includes(n)) && world.issues[n].state === 'open',
      );
      if (!free.length) return;
      world.deps[step.number] = free.slice(0, 2);
      for (const n of world.deps[step.number]) {
        world.issues[n].labels.add('ai:ready');
        await state.post(world.labelHook(n));
      }
    } else if (step.kind === 'epicVerdict') {
      // The epic review's one comment: every criterion met closes the epic (the forge refuses while a sub-issue is open), else it names the gap.
      if (issue.state !== 'open' || !world.deps[step.number]) return;
      world.comments += 1;
      issue.comments.push({
        id: world.comments,
        created_at: new Date(state.clock).toISOString(),
        user: { login: 'openhands' },
        body: step.ok ? 'All criteria are met.' : 'Missing: the second criterion.',
      });
      if (step.ok && world.deps[step.number].every((n) => world.issues[n].state === 'closed'))
        await apply({ kind: 'close', number: step.number });
    } else if (step.kind === 'mainCi') {
      // CI ran on the tip of the default branch (or of the branch the step names).
      const branch = step.branch ?? 'main';
      const sha = world.branches[branch];
      world.statuses[sha] = step.outcome;
      await state.post(world.mainCiHook(sha, step.outcome, branch));
    } else if (step.kind === 'revertPush') {
      // The revert agent pushes the revert of the newest merge, when a revert run is going.
      const reverting = state.jobs.list('running').some((job) => job.label === 'main:red');
      const merged = Object.values(world.pulls)
        .filter((entry) => entry.merged && !entry.revertOf)
        .at(-1);
      if (reverting && merged) world.pushRevert(merged);
    } else if (step.kind === 'endReruns') {
      for (const run of Object.values(world.runs))
        if (run.status === 'running') {
          run.status = step.green ? 'success' : 'failure';
          if (step.green) world.statuses[run.sha] = 'success';
        }
    } else if (step.kind === 'closePull') {
      if (pr) pr.state = 'closed';
    } else if (step.kind === 'end') {
      const running = Object.keys(world.conversations).filter((id) => world.conversations[id] === 'running');
      if (!running.length) return;
      const id = running[step.pick % running.length];
      world.conversations[id] = step.state;
      // A revert run that finishes has pushed its revert of the merge on the red default branch.
      const job = state.jobs.list('running').find((entry) => entry.conversation_id === id);
      const merged =
        job?.label === 'main:red' &&
        Object.values(world.pulls).find((entry) => entry.merged && entry.merge_sha === job.event.ci?.commit_sha);
      if (step.state === 'finished' && merged) world.pushRevert(merged);
    } else if (step.kind === 'tick') {
      state.clock += step.minutes * MINUTE;
      await state.dispatcher.tick();
      // The review sweep runs on a timer of its own (REVIEW_SWEEP_MINUTES) in real time; here it runs when that much fake time has passed.
      if (state.clock - (state.swept ?? 0) >= config.reviewSweepMinutes * MINUTE) {
        state.swept = state.clock;
        await state.dispatcher.sweep.run();
      }
    } else if (step.kind === 'restart') {
      // A pass a webhook started in the background finishes first: a process that is stopped does not write afterwards either.
      await drain();
      await state.jobs.persist(state.clock);
      await state.jobs.writes;
      await boot();
    }
    // What the forge sends because of what ForgeHands did (the push of a merge) arrives after the step.
    while (world.outbox.length) await state.post(world.outbox.shift());
  };
  const close = async () => {
    await drain();
    await new Promise((resolve) => state.server.close(resolve));
  };
  return { state, world, apply, drain, close, config, mode };
}

// What must hold after every step, whatever came before.
function checkInvariants(state, world, mode = 'comment') {
  const jobs = state.jobs.list();
  const active = jobs.filter((job) => ACTIVE.has(job.status));
  const keys = active.map((job) => job.key);
  assert.equal(
    new Set(keys).size,
    keys.length,
    'at most one active job per key: ' +
      active.map((job) => job.key + ' ' + job.status + (job.result ? ' (' + job.result + ')' : '')).join(', '),
  );
  for (const job of jobs.filter((entry) => entry.status === 'running')) {
    assert.ok(
      job.conversation_id && world.conversations[job.conversation_id],
      'a running job has a conversation OpenHands knows: ' + job.key,
    );
  }
  assert.deepEqual(world.botClosed ?? [], [], 'a merged bot pull request closes no ticket');
  const tiers = new Map();
  for (const job of jobs.filter((entry) => entry.status === 'running')) {
    const tier = state.dispatcher.tierOf(job) ?? state.dispatcher.config.routes.get(job.label)?.tier;
    tiers.set(tier, [...(tiers.get(tier) ?? []), job.key]);
  }
  for (const [tier, keys] of tiers)
    assert.ok(keys.length <= 1, 'tier ' + tier + ' never runs more than MAX_CONCURRENT_PER_TIER: ' + keys.join(', '));
  // A merge happens only for an approved pull request whose head is green, and never while HOLD_LABEL is on. A protected path merges only through two keys: every protected
  // file is a two-keys file, the security reviewer said OK on that very commit, the hold had run its time since then, and HOLD_LABEL was off.
  for (const pr of Object.values(world.pulls).filter((entry) => entry.merged)) {
    if (mode === 'review') {
      // Native reviews: an approval of a reviewer on exactly the merged commit, and no later request for changes on it.
      const onHead = (pr.reviews ?? []).filter((review) => review.commit_id === pr.head);
      assert.ok(
        onHead.some((review) => review.state === 'APPROVED'),
        'review mode: a merged pull request has an approval of its commit: #' + pr.number,
      );
      assert.notEqual(
        onHead.at(-1)?.state,
        'REQUEST_CHANGES',
        'review mode: the latest review of the merged commit is no request for changes: #' + pr.number,
      );
    } else {
      assert.ok(pr.labels.has('ai:approved'), 'a merged pull request was approved: #' + pr.number);
    }
    assert.equal(world.statuses[pr.head], 'success', 'a merged pull request had a green head: #' + pr.number);
    const merge = world.history.find((entry) => entry.pr === pr.number && entry.what === 'merge');
    assert.ok(!merge.labels.includes('ai:hold'), 'nothing merges while HOLD_LABEL is on: #' + pr.number);
    const protectedFiles = pr.files.filter(DENY);
    if (!protectedFiles.length) continue;
    assert.ok(
      protectedFiles.every(TWO_KEYS),
      'a deny file outside two_keys keeps the human: #' + pr.number + ' ' + pr.files.join(', '),
    );
    const reviews = pr.comments.filter(
      (comment) => comment.user.login === SECURITY_LOGIN && comment.body.includes('Commit ' + pr.head.slice(0, 8)),
    );
    const last = reviews.at(-1);
    assert.ok(
      last && last.body.startsWith('## Security review: OK'),
      'two keys need the security OK of the merged commit: #' + pr.number,
    );
    const agreed = Date.parse(last.created_at);
    const unheld =
      world.history.filter((entry) => entry.pr === pr.number && entry.what === 'unhold' && entry.at <= merge.at).at(-1)
        ?.at ?? 0;
    assert.ok(
      merge.at >= Math.max(agreed, unheld) + HOLD_MINUTES * MINUTE,
      'a two-keys merge waits TWO_KEYS_HOLD_MINUTES after both keys agreed and after the hold label came off: #' +
        pr.number,
    );
  }
}

// After the sequence the world settles: every conversation ends, every issue closes, and time passes. Nothing may be left active or held.
async function settle(state, world, apply) {
  for (const id of Object.keys(world.conversations))
    if (world.conversations[id] === 'running') world.conversations[id] = 'finished';
  for (const pr of Object.values(world.pulls)) if (pr.state === 'open') pr.state = 'closed';
  const passTime = async (rounds) => {
    for (let round = 0; round < rounds; round += 1) {
      for (const run of Object.values(world.runs)) if (run.status === 'running') run.status = 'failure';
      for (const id of Object.keys(world.conversations))
        if (world.conversations[id] === 'running')
          await apply({
            kind: 'end',
            pick: Object.keys(world.conversations)
              .filter((key) => world.conversations[key] === 'running')
              .indexOf(id),
            state: 'finished',
          });
      await apply({ kind: 'tick', minutes: 120 });
    }
  };
  // The tickets and sub-issues close first, and time passes: an epic's review then runs while the epic is still open, as it does when its
  // last sub-issue is closed by a merge. The epics close after that (the forge refuses while a sub-issue is open).
  const epics = new Set(Object.keys(world.deps).map(Number));
  for (const number of Object.keys(world.issues)
    .map(Number)
    .filter((n) => !epics.has(n)))
    await apply({ kind: 'close', number });
  await passTime(6);
  for (const number of epics) await apply({ kind: 'close', number });
  await passTime(12);
  const left = state.jobs
    .list()
    .filter((job) => ACTIVE.has(job.status))
    .map((job) => job.key + ' ' + job.status);
  assert.deepEqual(left, [], 'no job is left active once every issue is closed');
  assert.equal(state.jobs.holds.size, 0, 'no merge hold is left');
  assert.equal(state.jobs.stuck.size, 0, 'no stuck record is left');
  assert.equal(state.jobs.stalled.size, 0, 'no stalled record is left');
  assert.equal(state.jobs.epicGaps.size, 0, 'no epic gap record is left once the epic is closed');
}

async function replay(seed, restarts, file, list = steps(seed, restarts)) {
  const mode = modeOf(seed);
  const { state, world, apply, close } = await harness(file, mode);
  let index = 0;
  try {
    for (; index < list.length; index += 1) {
      await apply(list[index]);
      checkInvariants(state, world, mode);
    }
    await settle(state, world, apply);
  } catch (error) {
    // The node test reporter prints the stack of an assertion, so the seed and the steps go into a new error of their own.
    const replayed = new Error(
      error.message +
        '\nseed ' +
        seed +
        ' (' +
        mode +
        ' mode' +
        (restarts ? ', with restarts' : '') +
        ')' +
        ', at step ' +
        index +
        ' of\n' +
        list.map((step, at) => at + ' ' + JSON.stringify(step)).join('\n'),
      { cause: error },
    );
    replayed.stack = replayed.message;
    throw replayed;
  } finally {
    await close();
  }
  await state.jobs.persist(state.clock);
  await state.jobs.writes;
  return { state, world };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgehands-replay-'));
});
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));

test('the seeded generator gives the same sequence for the same seed', () => {
  const first = prng(42);
  const second = prng(42);
  const a = Array.from({ length: 5 }, () => first.next());
  assert.deepEqual(
    a,
    Array.from({ length: 5 }, () => second.next()),
  );
  assert.notDeepEqual(
    a,
    Array.from({ length: 5 }, () => prng(43).next()),
  );
  assert.deepEqual(steps(7, true), steps(7, true));
});

test('random sequences of labels, comments, closes and ended runs keep one active job per key and leave nothing behind', async () => {
  let started = 0;
  for (const seed of seeds())
    started += (await replay(seed, false, join(dir, 'plain-' + seed + '.json'))).world.started.length;
  assert.ok(
    started >= seeds().length,
    'the sequences start runs at all (' + started + ' starts), or the invariants would hold for nothing',
  );
});

test('the same sequences with ForgeHands restarting in between keep the invariants', async () => {
  for (const seed of seeds()) await replay(seed, true, join(dir, 'restart-' + seed + '.json'));
});

test('a restart in the middle of a sequence ends in the same ledger as the run without it', async () => {
  for (const seed of seeds()) {
    const plain = steps(seed, false);
    const random = prng(seed ^ 0x5bd1e995);
    const at = 1 + random.int(plain.length - 1);
    const fileA = join(dir, 'a-' + seed + '.json');
    const fileB = join(dir, 'b-' + seed + '.json');
    const a = await harness(fileA, modeOf(seed));
    const b = await harness(fileB, modeOf(seed));
    for (let index = 0; index < plain.length; index += 1) {
      if (index === at) {
        await b.apply({ kind: 'restart' });
        // A start runs the closed-ticket sweep at once (TicketCleanup.sweepClosed, "once a day and at start"). The run without a restart
        // sweeps at the same point, so that the restart is the only difference between the two, not the time of the daily sweep.
        a.state.dispatcher.ticketCleanup.nextClosedSweep = 0;
      }
      // Both runs wait for the pass a webhook starts in the background, so that only the restart tells them apart.
      await a.apply(plain[index]);
      await a.drain();
      await b.apply(plain[index]);
      await b.drain();
    }
    await a.close();
    await b.close();
    await a.state.jobs.persist(a.state.clock);
    await a.state.jobs.writes;
    await b.state.jobs.persist(b.state.clock);
    await b.state.jobs.writes;
    const ledger = async (file) => {
      let raw = await readFile(file, 'utf8');
      // Job ids are random per store: every mention of one (the job itself, a stalled record's run) becomes its key and creation time.
      for (const job of JSON.parse(raw).jobs)
        raw = raw.replaceAll(JSON.stringify(job.id), JSON.stringify(job.key + '@' + job.created));
      const content = JSON.parse(raw);
      // archived_view may differ on purpose: the closed-ticket sweep runs at start (see sweepClosed), so a restart can mark a closed ticket
      // earlier than a day later. Everything else must agree.
      content.jobs = content.jobs
        .map(({ archived_view, ...rest }) => rest)
        .sort((x, y) => (x.key + x.created).localeCompare(y.key + y.created));
      return content;
    };
    assert.deepEqual(await ledger(fileB), await ledger(fileA), 'seed ' + seed + ', restart before step ' + at);
  }
});

const replayControlToken = 'synthetic-replay-control-token';
async function httpControl(state, action, body) {
  const response = await fetch(
    `http://127.0.0.1:${state.server.address().port}/api/control${action ? '/' + action : ''}`,
    {
      method: action ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${replayControlToken}`, 'content-type': 'application/json' },
      body: action ? JSON.stringify({ reason: 'Replay maintenance', ...body }) : undefined,
    },
  );
  assert.equal(response.status, 200);
  return (await response.json()).scopes;
}

test('HTTP global drain survives restart, lets active review merge and holds new work until resume', async (t) => {
  const { state, world, apply, drain, close } = await harness(join(dir, 'drain.json'), 'comment', {
    CONTROL_TOKEN: replayControlToken,
  });
  t.after(close);
  await apply({ kind: 'push', number: 1 });
  const pull = world.pullOf(1);
  await apply({ kind: 'ci', number: 1, outcome: 'success' });
  await apply({ kind: 'tick', minutes: 1 });
  const [review] = state.jobs.list('running');
  assert.equal(review?.label, 'ci:success');
  const global = (scopes) => scopes.find((entry) => entry.scope === 'global');
  assert.equal(global(await httpControl(state, 'drain')).state, 'draining');
  await apply({ kind: 'label', number: 2, label: 'ai:ready' });
  await drain();
  const ticket = (status) => state.jobs.list(status).some((job) => job.event.issue?.number === 2);
  assert.ok(ticket('queued'));
  await apply({ kind: 'restart' });
  assert.equal(global(await httpControl(state)).state, 'draining');
  await apply({ kind: 'verdict', number: 1, ok: true });
  await apply({ kind: 'approve', number: 1 });
  world.conversations[review.conversation_id] = 'finished';
  await apply({ kind: 'tick', minutes: 1 });
  assert.ok(pull.merged);
  assert.equal(global(await httpControl(state)).state, 'drained');
  assert.ok(ticket('queued'));
  assert.equal(global(await httpControl(state, 'resume')).state, 'running');
  await drain();
  assert.ok(ticket('running'));
});

test('HTTP repository pause holds only matching work', async (t) => {
  const other = 'owner/other';
  const { state, world, apply, drain, close } = await harness(
    join(dir, 'pause.json'),
    'comment',
    {
      CONTROL_TOKEN: replayControlToken,
      ALLOWED_REPOS: `${REPO},${other}`,
    },
    (send) => (url, init) => send(String(url).replace(`/api/v1/repos/${other}/`, `/api/v1/repos/${REPO}/`), init),
  );
  t.after(close);
  assert.equal(
    (await httpControl(state, 'pause', { repository: REPO })).find((entry) => entry.scope === `repository:${REPO}`)
      .state,
    'paused',
  );
  await apply({ kind: 'label', number: 1, label: 'ai:ready' });
  world.issues[2].labels.add('ai:ready');
  const [event, payload] = world.labelHook(2);
  await state.post([
    event,
    {
      ...payload,
      repository: {
        ...payload.repository,
        full_name: other,
        name: 'other',
        clone_url: `https://forge.example/${other}.git`,
      },
    },
  ]);
  await drain();
  assert.deepEqual(
    state.jobs.list('running').map((job) => job.event.repository.full_name),
    [other],
  );
  assert.deepEqual(
    state.jobs.list('queued').map((job) => job.event.repository.full_name),
    [REPO],
  );
});

test('a worker job keeps the Base branch it was admitted on, and a Base the forge cannot confirm starts no job, across a restart', async () => {
  const file = join(dir, 'base-admission.json');
  const { state, world, apply, close } = await harness(file, 'comment');
  // A branch the forge confirms; a literal Base, a Base given as a version tag, a fenced Base and a missing branch and a repeated Base.
  world.branches['release/1.0'] = world.branches.main;
  world.issues[1].body = 'Fix the page.';
  world.issues[2].body = 'Base: release/1.0\n\nFix the page.';
  world.issues[3].body = 'Base: v1.0.0\n\nFix the page.';
  world.issues[4].body = 'Base: release/9.9\n\nFix the page.';
  world.issues[5].body = 'Base: main\nBase: main\n\nFix the page.';
  world.issues[6].body = '```\nBase: release/1.0\n```\n\nFix the page.';
  world.deps[2] = [6];
  for (const number of [1, 2, 3, 4, 5, 6]) await apply({ kind: 'label', number, label: 'ai:ready' });
  const admitted = (jobs) =>
    Object.fromEntries(
      jobs.filter((job) => job.event.issue.number <= 6).map((job) => [job.event.issue.number, job.base_branch ?? null]),
    );
  const before = admitted(state.jobs.list());
  assert.deepEqual(before, { 1: 'main', 2: 'release/1.0', 3: 'release/1.0', 6: 'main' });
  assert.equal(state.jobs.list().find((job) => job.event.issue.number === 2).status, 'waiting');
  await close();
  await state.jobs.persist(state.clock);
  await state.jobs.writes;
  const reloaded = new JobStore(file, quiet);
  await reloaded.load();
  assert.deepEqual(admitted(reloaded.list()), before, 'the Base branch survives a reload of the ledger');
});

test('a pull request job keeps the base the forge reports for it, and a Base line on its ticket does not change that, across a restart', async (t) => {
  const file = join(dir, 'base-pull-admission.json');
  const { state, world, apply, close } = await harness(file, 'comment');
  t.after(close);
  // Pull request 101 targets release/1.0 while its ticket says Base: main; pull request 102 targets the default branch while its ticket names release/1.0.
  world.branches['release/1.0'] = world.branches.main;
  world.issues[1].body = 'Base: main\n\nFix the page.';
  world.issues[2].body = 'Base: release/1.0\n\nFix the page.';
  world.push(1, ['src/issue-1.ts']);
  world.pulls[101].baseRef = 'release/1.0';
  world.push(2, ['src/issue-2.ts']);
  await apply({ kind: 'ci', number: 1, outcome: 'success' });
  await apply({ kind: 'ci', number: 2, outcome: 'success' });
  const pullJobs = () => state.jobs.list().filter((job) => job.event.pull_request);
  const baseOf = (jobs) =>
    Object.fromEntries(jobs.map((job) => [job.event.pull_request.number, job.base_branch ?? null]));
  const before = baseOf(pullJobs());
  assert.deepEqual(
    before,
    { 101: 'release/1.0', 102: 'main' },
    'each pull request job takes the base its pull request targets',
  );
  await close();
  await state.jobs.persist(state.clock);
  await state.jobs.writes;
  const reloaded = new JobStore(file, quiet);
  await reloaded.load();
  assert.deepEqual(
    baseOf(reloaded.list().filter((job) => job.event.pull_request)),
    before,
    'the pull request bases survive a reload of the ledger',
  );
});

test('a pull request whose base the forge cannot read is not queued, and is queued once the read works', async (t) => {
  const file = join(dir, 'base-pull-unavailable.json');
  let unreadable = true;
  // The forge refuses the read of pull request 101 while the flag is set; every other request is answered as usual.
  const refusePull = (send) => async (url, request) => {
    if (unreadable && request.method === 'GET' && new URL(String(url)).pathname.endsWith('/pulls/101'))
      return { ok: false, status: 500, json: async () => ({}), text: async () => 'HTTP 500' };
    return send(url, request);
  };
  const { state, world, apply, close } = await harness(file, 'comment', {}, refusePull);
  t.after(close);
  world.push(1, ['src/issue-1.ts']);
  await apply({ kind: 'ci', number: 1, outcome: 'success' });
  const pullJobs = () => state.jobs.list().filter((job) => job.event.pull_request);
  assert.deepEqual(pullJobs(), [], 'no job is stored against a base the forge did not confirm');
  unreadable = false;
  await apply({ kind: 'ci', number: 1, outcome: 'success' });
  assert.deepEqual(
    pullJobs().map((job) => job.base_branch),
    ['main'],
    'the job is stored once the forge names the base',
  );
  await close();
  await state.jobs.persist(state.clock);
  await state.jobs.writes;
  const reloaded = new JobStore(file, quiet);
  await reloaded.load();
  assert.deepEqual(
    reloaded
      .list()
      .filter((job) => job.event.pull_request)
      .map((job) => job.base_branch),
    ['main'],
    'the stored base survives a reload of the ledger',
  );
});

test('a malformed Base line starts no ticket job, and does not change the base of a pull request on that ticket', async (t) => {
  const file = join(dir, 'base-malformed.json');
  const { state, world, apply, close } = await harness(file, 'comment');
  t.after(close);
  world.issues[1].body = 'Base: a b\n\nFix the page.';
  await apply({ kind: 'label', number: 1, label: 'ai:ready' });
  assert.deepEqual(
    state.jobs.list().filter((job) => job.event.issue.number === 1 && !job.event.pull_request),
    [],
    'a ticket whose Base line is malformed is not queued',
  );
  world.issues[2].body = 'Base: a b\n\nFix the page.';
  world.push(2, ['src/issue-2.ts']);
  await apply({ kind: 'ci', number: 2, outcome: 'success' });
  assert.deepEqual(
    state.jobs
      .list()
      .filter((job) => job.event.pull_request)
      .map((job) => job.base_branch),
    ['main'],
    'the pull request of a ticket with a malformed Base line takes the base the forge reports',
  );
});

test('worker prompts lead to draft pull requests against the stored Base or the default branch', async (t) => {
  const file = join(dir, 'base-checkout.json');
  const { state, world, apply, drain, close } = await harness(file, 'comment');
  t.after(close);
  world.branches['release/1.0'] = world.commit('e');
  world.issues[1].body = 'Fix the page.';
  world.issues[2].body = 'Base: release/1.0\n\nFix the page.';
  await apply({ kind: 'label', number: 1, label: 'ai:ready' });
  await apply({ kind: 'label', number: 2, label: 'ai:ready' });
  // One run starts at a time: each finished run frees the slot for the next ticket.
  for (let round = 0; round < 4; round += 1) {
    await apply({ kind: 'tick', minutes: 1 });
    await drain();
    for (const { id } of world.started) {
      if (world.conversations[id] !== 'running') continue;
      world.openWorkerPull(id);
      world.conversations[id] = 'finished';
    }
  }
  for (const [issue, base] of [[1, 'main'], [2, 'release/1.0']]) {
    const pr = world.pullOf(issue);
    assert.ok(pr, `the worker for issue #${issue} opened a pull request`);
    const response = await world.send(`https://forge.example/api/v1/repos/${REPO}/pulls/${pr.number}`, { method: 'GET' });
    assert.equal(response.status, 200);
    const pull = await response.json();
    assert.equal(pull.draft, true);
    assert.equal(pull.head.ref, `ai/issue-${issue}`);
    assert.equal(pull.base.ref, base);
  }
  const releasePull = world.pullOf(2);
  await apply({ kind: 'ci', number: 2, outcome: 'success' });
  const followUp = state.jobs.list().find((job) => job.event.pull_request?.number === releasePull.number);
  assert.equal(followUp?.base_branch, 'release/1.0');
});

test('a worker run gets the comments of its ticket in a data block, and a comment from an unapproved login is labelled as such', async (t) => {
  const file = join(dir, 'discussion-block.json');
  const { world, apply, drain, close } = await harness(file, 'comment');
  t.after(close);
  world.issues[1].comments.push({
    id: 901,
    created_at: new Date(START).toISOString(),
    body: 'Please use the blue header.',
    user: { login: 'stranger' },
  });
  await apply({ kind: 'label', number: 1, label: 'ai:ready' });
  await apply({ kind: 'tick', minutes: 1 });
  await drain();
  const prompt = world.started
    .map((start) => start.body.initial_message.content[0].text)
    .find((text) => text.includes('issue #1 in'));
  assert.ok(prompt, 'the run for the ticket starts');
  assert.match(prompt, /comment \(comment 901\) by stranger, approved: no/);
  assert.match(prompt, /Please use the blue header\./);
  assert.doesNotMatch(prompt, /GET \S*\/(comments|reviews)/, 'the worker is not sent to read the comments itself');
});

// The prompts a worker, a review and a conflict round get for a Base other than the default branch. Without the base, the prompts are the default-branch ones.
test('a pull request on a release base is compared and rebased against that base, and a default-base pull request prompt is unchanged', () => {
  const config = loadConfig(env(join(dir, 'prompt-base.json')));
  const repository = { full_name: REPO, clone_url: null, default_branch: 'main' };
  const issue = { number: 1, title: 'Fix the page', body: 'Fix the page.', html_url: null, comments: 0 };
  const sender = { login: 'marcel' };
  const pullRequest = { number: 5, head_ref: 'ai/issue-1', html_url: null };
  const ci = { run_id: 9, workflow: 'ci', commit_sha: 'a'.repeat(40), status: 'success', html_url: null };
  const review = { type: 'ci.success', repository, issue, label: 'ci:success', sender, pull_request: pullRequest, ci };
  const conflict = {
    type: 'pull_request.conflict',
    repository,
    issue,
    label: 'ci:success',
    sender,
    pull_request: pullRequest,
    base_sha: 'b'.repeat(40),
  };
  const worker = { type: 'issue.label', repository, issue, label: 'ai:ready', sender };

  const onRelease = buildPrompt(review, config, null, [], undefined, null, undefined, 'release/1.0');
  assert.match(
    onRelease,
    /Base branch of this pull request: "release\/1\.0"\. Its diff and any comparison are against that branch/,
  );
  assert.match(onRelease, /never onto another branch\. Never push to it either\./);
  assert.match(onRelease, /Default branch: main\. Never push to it, never merge\. Base branch of this pull request/);

  const conflictOnRelease = buildPrompt(conflict, config, null, [], undefined, null, undefined, 'release/1.0');
  assert.match(conflictOnRelease, /Its branch conflicts with release\/1\.0\. Resolve the conflict\./);
  assert.match(
    conflictOnRelease,
    /2\. Rebase the branch onto its base branch release\/1\.0: `git rebase origin\/release\/1\.0`/,
  );
  assert.ok(!conflictOnRelease.includes('which moved to'), 'the default-branch tip is not named for another base');

  const workerOnRelease = buildPrompt(worker, config, null, [], undefined, null, undefined, 'release/1.0');
  assert.match(
    workerOnRelease,
    /open the draft pull request against "release\/1\.0", and never push to "release\/1\.0"/,
  );
  assert.match(workerOnRelease, /git checkout -B release\/1\.0 origin\/release\/1\.0/);

  const defaultReview = buildPrompt(review, config);
  assert.ok(
    !defaultReview.includes('Base branch of this pull request'),
    'a pull request without a base directive names none',
  );
  assert.equal(
    buildPrompt(review, config, null, [], undefined, null, undefined, 'main'),
    defaultReview,
    'the default branch as base changes nothing',
  );
  const defaultConflict = buildPrompt(conflict, config);
  assert.match(defaultConflict, /Its branch conflicts with main \(which moved to bbbbbbbb\)\. Resolve the conflict\./);
  assert.match(defaultConflict, /2\. Rebase the branch onto the default branch: `git rebase origin\/main`/);
  assert.ok(
    !buildPrompt(worker, config).includes('draft pull request against'),
    'a ticket without a Base keeps the default prompt',
  );
});

// WAIT_FOR_SAME_FILES is off by default: these tests turn it on.
const SAME_FILES = { WAIT_FOR_SAME_FILES: '1' };
// The fake forge lists every pull request on the default branch; this reports the given numbers on another base, as a pull request on a release branch would be.
const reportingBase =
  (ref, ...numbers) =>
  (send) =>
  async (url, request) => {
    const response = await send(url, request);
    if (!new URL(String(url)).pathname.endsWith('/pulls')) return response;
    const rows = await response.json();
    const moved = rows.map((pr) => (numbers.includes(pr.number) ? { ...pr, base: { ...pr.base, ref } } : pr));
    return { ok: true, status: response.status, json: async () => moved, text: async () => JSON.stringify(moved) };
  };

test('a ticket on another Base is not held back by an older ticket that shares its files there', async (t) => {
  const file = join(dir, 'base-files-ledger.json');
  const { state, world, apply, drain, close } = await harness(file, 'comment', SAME_FILES);
  t.after(close);
  world.branches['release/1.0'] = world.branches.main;
  world.issues[1].body = 'Base: release/1.0\n\n## Exact files\n- `src/shared.ts`\n';
  world.issues[2].body = '## Exact files\n- `src/shared.ts`\n';
  world.deps[1] = [6];
  await apply({ kind: 'label', number: 1, label: 'ai:ready' });
  await apply({ kind: 'label', number: 2, label: 'ai:ready' });
  await apply({ kind: 'tick', minutes: 1 });
  await drain();
  const second = state.jobs.list().find((job) => job.event.issue.number === 2);
  assert.equal(state.jobs.list().find((job) => job.event.issue.number === 1).status, 'waiting');
  assert.equal(second.base_branch, 'main');
  assert.equal(second.waiting_for_files, undefined, 'the job on release/1.0 does not hold the default-branch ticket');
  assert.notEqual(second.status, 'waiting');
});

test('a ticket on the same Base waits for an older ticket that shares its files, and starts when that ticket closes', async (t) => {
  const file = join(dir, 'base-files-same-ledger.json');
  const { state, world, apply, drain, close } = await harness(file, 'comment', SAME_FILES);
  t.after(close);
  world.issues[1].body = '## Exact files\n- `src/shared.ts`\n';
  world.issues[2].body = '## Exact files\n- `src/shared.ts`\n';
  world.deps[1] = [6];
  await apply({ kind: 'label', number: 1, label: 'ai:ready' });
  await apply({ kind: 'label', number: 2, label: 'ai:ready' });
  await apply({ kind: 'tick', minutes: 1 });
  await drain();
  const second = () => state.jobs.list().find((job) => job.event.issue.number === 2);
  assert.deepEqual(second().waiting_for_files, [1], 'the older ticket on the same Base holds the newer one');
  assert.equal(second().status, 'waiting');
  await apply({ kind: 'close', number: 6, by: 'human' });
  await apply({ kind: 'tick', minutes: 1 });
  await drain();
  assert.notEqual(state.jobs.list().find((job) => job.event.issue.number === 1).status, 'waiting');
  assert.deepEqual(second().waiting_for_files, [1], 'the newer ticket still waits while the older one is active');
  await apply({ kind: 'close', number: 1 });
  await apply({ kind: 'tick', minutes: 1 });
  await drain();
  assert.equal(second().waiting_for_files, undefined, 'the wait ends when the older ticket is closed');
  assert.notEqual(second().status, 'waiting');
});

test('a ticket on another Base is not held back by an open pull request on the same files there', async (t) => {
  const file = join(dir, 'base-files-pull.json');
  const { state, world, apply, drain, close } = await harness(
    file,
    'comment',
    SAME_FILES,
    reportingBase('release/1.0', 101),
  );
  t.after(close);
  world.push(1, ['src/shared.ts']);
  world.issues[2].body = '## Exact files\n- `src/shared.ts`\n';
  await apply({ kind: 'label', number: 2, label: 'ai:ready' });
  await apply({ kind: 'tick', minutes: 1 });
  await drain();
  const second = state.jobs.list().find((job) => job.event.issue.number === 2);
  assert.equal(
    second.waiting_for_files,
    undefined,
    'the pull request on release/1.0 does not hold the default-branch ticket',
  );
  assert.notEqual(second.status, 'waiting');
});

test('a ticket on the same Base waits for an open pull request on the same files, and starts when that pull request closes', async (t) => {
  const file = join(dir, 'base-files-pull-same.json');
  const { state, world, apply, drain, close } = await harness(file, 'comment', SAME_FILES);
  t.after(close);
  world.push(1, ['src/shared.ts']);
  world.issues[2].body = '## Exact files\n- `src/shared.ts`\n';
  await apply({ kind: 'label', number: 2, label: 'ai:ready' });
  await apply({ kind: 'tick', minutes: 1 });
  await drain();
  const second = () => state.jobs.list().find((job) => job.event.issue.number === 2);
  assert.deepEqual(second().waiting_for_files, [1], 'the open pull request on the same Base holds the newer ticket');
  await apply({ kind: 'closePull', number: 1 });
  await apply({ kind: 'close', number: 1 });
  await apply({ kind: 'tick', minutes: 1 });
  await drain();
  assert.equal(second().waiting_for_files, undefined, 'the wait ends when the pull request is closed');
  assert.notEqual(second().status, 'waiting');
});

// The forge cannot say which base the pull request of issue 1 (number 101) has: its read answers 500, as an outage would.
const unreadablePullBase = (send) => async (url, request) => {
  if (request.method === 'GET' && new URL(String(url)).pathname.endsWith('/pulls/101'))
    return { ok: false, status: 500, json: async () => ({ message: 'HTTP 500' }), text: async () => 'HTTP 500' };
  return send(url, request);
};

test('a pull request run with an unreadable base is held before any prompt, and pushes and rebases nothing', async (t) => {
  const file = join(dir, 'pr-base-unreadable.json');
  // Admission reads the base of pull request 101 once and it is stored with the job; the read the run makes after that fails.
  let reads = 0;
  const unreadableAfterAdmission = (send) => async (url, request) => {
    if (request.method === 'GET' && new URL(String(url)).pathname.endsWith('/pulls/101') && (reads += 1) > 1)
      return { ok: false, status: 500, json: async () => ({ message: 'HTTP 500' }), text: async () => 'HTTP 500' };
    return send(url, request);
  };
  const { state, world, apply, drain, close } = await harness(file, 'comment', {}, unreadableAfterAdmission);
  t.after(close);
  world.push(1);
  await apply({ kind: 'ci', number: 1, outcome: 'success' });
  await drain();
  const run = state.jobs.list().find((job) => job.event.pull_request?.number === 101 && job.event.ci);
  assert.ok(run, 'the pull request run was admitted');
  assert.equal(run.status, 'done', 'the run ends without a conversation');
  assert.equal(run.result, 'pr_base_unreadable');
  assert.equal(world.started.length, 0, 'no worker, review or fix prompt reaches OpenHands');
  assert.ok(
    world.writes.every((write) => !/rebase|\/update|merge/i.test(write)),
    'nothing is pushed or rebased',
  );
});

test('a ticket run starts as before while the base of a pull request cannot be read', async (t) => {
  const file = join(dir, 'pr-base-unreadable-ticket.json');
  const { state, world, apply, drain, close } = await harness(file, 'comment', {}, unreadablePullBase);
  t.after(close);
  await apply({ kind: 'label', number: 2, label: 'ai:ready' });
  await apply({ kind: 'tick', minutes: 1 });
  await drain();
  const ticket = state.jobs.list().find((job) => job.event.issue.number === 2);
  assert.notEqual(ticket.result, 'pr_base_unreadable');
  assert.equal(world.started.length, 1, 'the ticket starts its worker');
});

test('a pull request run with a readable base works against that base', async (t) => {
  const file = join(dir, 'pr-base-readable.json');
  // The single pull request read reports the base too, since that is the read a run takes its base from.
  const releaseBase = (send) => async (url, request) => {
    const response = await reportingBase('release/1.0', 101)(send)(url, request);
    if (request.method !== 'GET' || !new URL(String(url)).pathname.endsWith('/pulls/101')) return response;
    const pull = await response.json();
    const moved = { ...pull, base: { ...pull.base, ref: 'release/1.0' } };
    return { ok: true, status: response.status, json: async () => moved, text: async () => JSON.stringify(moved) };
  };
  const { state, world, apply, drain, close } = await harness(file, 'comment', {}, releaseBase);
  t.after(close);
  world.push(1);
  await apply({ kind: 'ci', number: 1, outcome: 'success' });
  await drain();
  const run = state.jobs.list().find((job) => job.event.pull_request?.number === 101 && job.event.ci);
  assert.notEqual(run.result, 'pr_base_unreadable', 'a readable base does not hold the run');
  assert.ok(world.started.length >= 1, 'the run starts a conversation');
  assert.ok(
    world.started.some((entry) => JSON.stringify(entry.body).includes('release/1.0')),
    'the prompt names the base the forge reports',
  );
});

// REVERT_ON_RED on a release branch: a merge ForgeHands made into release/1.0 is reverted there when that branch goes red, and a red default branch
// does not revert that merge.
test('a red release branch after a merge into it is reverted on that branch, and a red default branch does not revert that merge', async (t) => {
  const file = join(dir, 'release-red-ledger.json');
  const { state, world, apply, drain, close } = await harness(file, 'comment');
  t.after(close);
  world.branches['release/1.0'] = world.branches.main;
  world.push(1, ['src/issue-1.ts']);
  world.pulls[101].baseRef = 'release/1.0';
  await apply({ kind: 'ship', number: 1, main: 'none' });
  await drain();
  assert.equal(world.pulls[101].merged, true, 'the release pull request merged');
  const merge = state.jobs.merges.find((entry) => entry.number === 101);
  assert.equal(merge.base, 'release/1.0', 'the ledger keeps the base it merged into');
  const reverts = () => state.jobs.list().filter((job) => job.label === 'main:red');
  // The release branch goes red after the merge: its run is rerun once, and the failed rerun starts the revert on that branch.
  await apply({ kind: 'mainCi', outcome: 'failure', branch: 'release/1.0' });
  await drain();
  await apply({ kind: 'endReruns', green: false });
  await apply({ kind: 'tick', minutes: 1 });
  await drain();
  assert.equal(reverts().length, 1, 'one revert run for the release branch');
  assert.equal(reverts()[0].event.ci.branch, 'release/1.0', 'the revert targets release/1.0');
  assert.equal(reverts()[0].event.repository.default_branch, 'main', 'the repository keeps its default branch');
  // The default branch goes red on its own tip, which is not the merge: no second revert.
  await apply({ kind: 'mainCi', outcome: 'failure' });
  await drain();
  assert.equal(reverts().length, 1, 'a red default branch adds no revert');
});
