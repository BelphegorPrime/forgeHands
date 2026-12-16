// @ts-nocheck -- fixtures and fakes are deliberately loose (see test/plan-answers.test.ts)

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { InheritDeps } from '#src/agent/inherit-deps.js';
import { loadConfig } from '#src/config.js';
import { createDispatcher } from '#src/runtime/dispatcher.js';
import { JobStore } from '#src/store/jobs.js';
import {
  API,
  ctx,
  env,
  event,
  fakeApi,
  fakeForgejo,
  issue as forgeIssue,
  PLANNER,
  quiet,
  repo,
  starts,
} from './helpers/direct.ts';

const config = { forgeAccess: true, dryRun: false, dryRunRepos: new Set(), operatorLabel: 'needs:operator' };
const hooks = {
  created: (job, deps) => deps.filter((d) => d.number >= 30),
  isPlanner: (label) => label === 'ai:plan',
};
const job = {
  status: 'done',
  label: 'ai:plan',
  local_parent_deps: [1],
  event: { repository: { full_name: 'owner/hello' }, issue: { number: 26 } },
};

function issue(number, state = 'open', labels = [], dependencyRepository = 'owner/hello') {
  return { number, state, labels, dependencyRepository };
}

function setup(dependencies, failingIssue?, options = {}) {
  const calls = [];
  const messages = [];
  // The planner's current dependency list includes #1 for fixtures unless overridden.
  if (!options.explicitParent) dependencies.set(26, [issue(1), ...(dependencies.get(26) ?? [])]);
  const forge = {
    async dependencies(repo, n) {
      return dependencies.get(n) ?? [];
    },
    async addDependency(repo, n, dep) {
      if (n === failingIssue) throw new Error('boom');
      calls.push([n, dep]);
    },
  };
  const logger = { error: (...args) => messages.push(args.join(' ')) };
  const testHooks = { ...hooks, ...options.hooks };
  return {
    inherit: new InheritDeps({ ...config, ...options.config }, forge, logger, testHooks),
    calls,
    messages,
  };
}

test('a closed dependency of the planned ticket is not copied', async () => {
  const { inherit, calls } = setup(new Map([[26, [issue(30, 'closed')]]]));
  assert.equal(await inherit.afterPlanner(job), 0);
  assert.deepEqual(calls, []);
});

test('a sub-issue that already has the dependency, an operator ticket and the dependency itself get no second link', async () => {
  const { inherit, calls } = setup(
    new Map([
      [26, [issue(30), issue(31, 'open', [{ name: 'needs:operator' }]), issue(32)]],
      [30, [issue(1)]],
    ]),
  );
  assert.equal(await inherit.afterPlanner({ ...job, local_parent_deps: [1, 32] }), 1);
  assert.deepEqual(calls, [[30, 32]]);
});

test('a dependency that would make a cycle is not added', async () => {
  const { inherit, calls } = setup(
    new Map([
      [26, [issue(30)]],
      [1, [issue(30)]],
    ]),
  );
  assert.equal(await inherit.afterPlanner(job), 0);
  assert.deepEqual(calls, []);
});

test('a failing write is logged and the other sub-issues still get theirs', async () => {
  const { inherit, calls, messages } = setup(new Map([[26, [issue(30), issue(31)]]]), 30);
  assert.equal(await inherit.afterPlanner(job), 1);
  assert.deepEqual(calls, [[31, 1]]);
  assert.ok(messages.some((message) => message.includes('could not add the dependency #1 to #30:')));
});

test('DRY_RUN adds nothing', async () => {
  const { inherit, calls } = setup(new Map([[26, [issue(30)]]]), undefined, {
    config: { dryRun: true },
  });
  assert.equal(await inherit.afterPlanner(job), 0);
  assert.deepEqual(calls, []);
});

test('a planner that failed or created nothing adds nothing', async () => {
  const failed = setup(new Map([[26, [issue(30)]]]));
  assert.equal(await failed.inherit.afterPlanner({ ...job, status: 'failed' }), 0);
  assert.deepEqual(failed.calls, []);

  const noSubIssues = setup(new Map([[26, []]]), undefined, {
    hooks: { created: () => [] },
  });
  assert.equal(await noSubIssues.inherit.afterPlanner(job), 0);
  assert.deepEqual(noSubIssues.calls, []);

  const noParentDeps = setup(new Map([[26, [issue(30)]]]));
  assert.equal(await noParentDeps.inherit.afterPlanner({ ...job, local_parent_deps: [] }), 0);
  assert.deepEqual(noParentDeps.calls, []);
});

test('every open sub-issue gets the open dependencies', async () => {
  const { inherit, calls } = setup(new Map([[26, [issue(30), issue(31)]]]));
  assert.equal(await inherit.afterPlanner(job), 2);
  assert.deepEqual(calls, [
    [30, 1],
    [31, 1],
  ]);
});

test('inheritance ignores closed blockers and foreign or unverified links with the same issue number', async () => {
  const { inherit, calls } = setup(
    new Map([
      [
        26,
        [
          issue(1, 'open', [], 'owner/other'),
          issue(2, 'closed'),
          issue(3, 'open', [], ''),
          issue(4),
          issue(30, 'open', [], 'owner/other'),
          issue(31, 'open', [], ''),
          issue(32),
        ],
      ],
    ]),
    undefined,
    { explicitParent: true },
  );
  assert.equal(await inherit.afterPlanner({ ...job, local_parent_deps: [1, 2, 3, 4] }), 1);
  assert.deepEqual(calls, [[32, 4]]);
});

test('legacy number-only snapshots cannot cause dependency writes', async () => {
  const { inherit, calls } = setup(new Map([[26, [issue(30)]]]));
  const { local_parent_deps: _unverified, ...oldJob } = job;
  assert.equal(await inherit.afterPlanner({ ...oldJob, parent_deps: [1] }), 0);
  assert.deepEqual(calls, []);
});

test('failed dependency reads and invalid sub-issues are logged or ignored', async () => {
  const failedParentRead = setup(new Map());
  failedParentRead.inherit.forge.dependencies = async () => {
    throw new Error('parent read failed');
  };
  assert.equal(await failedParentRead.inherit.afterPlanner(job), 0);
  assert.ok(failedParentRead.messages.some((message) => message.includes('could not read the dependencies of #26')));

  const messages = [];
  const forge = {
    async dependencies(_repo, number) {
      if (number === 26) return [issue(1)];
      if (number === 30) throw new Error('sub read failed');
      if (number === 31) return [issue(30, 'open')];
      if (number === 1) throw new Error('blocker read failed');
      return [];
    },
    async addDependency() {},
  };
  const inherit = new InheritDeps(
    { ...config },
    forge,
    { error: (...args) => messages.push(args.join(' ')) },
    {
      created: () => [
        { number: 30, state: 'open', labels: [], dependencyRepository: 'owner/hello' },
        { number: 31, state: 'closed', labels: [], dependencyRepository: 'owner/hello' },
        { number: 32, state: 'open', labels: [], dependencyRepository: 'owner/other' },
        { number: 33, state: 'open', labels: [], dependencyRepository: 'owner/hello' },
        { number: -1, state: 'open', labels: [], dependencyRepository: 'owner/hello' },
      ],
      isPlanner: () => true,
    },
  );
  assert.equal(await inherit.afterPlanner(job), 0);
  assert.ok(messages.some((message) => message.includes('could not read the dependencies of #30')));
});

test('inheritance skips invalid parent dependencies and read failures for individual blockers', async () => {
  const calls = [];
  const messages = [];
  const forge = {
    async dependencies(_repo, number) {
      if (number === 26) return [issue(1), issue(2), issue(30)];
      if (number === 30) throw new Error('sub read failed');
      if (number === 1) throw new Error('blocker read failed');
      return [];
    },
    async addDependency(_repo, sub, dep) {
      calls.push([sub, dep]);
    },
  };
  const inherit = new InheritDeps(
    { ...config },
    forge,
    { error: (...args) => messages.push(args.join(' ')) },
    {
      created: () => [{ number: 30, state: 'open', labels: [], dependencyRepository: 'owner/hello' }],
      isPlanner: () => true,
    },
  );
  assert.equal(await inherit.afterPlanner({ ...job, local_parent_deps: [0, -1, 1.5, 1, 2] }), 0);
  assert.deepEqual(calls, []);
  assert.ok(messages.some((message) => message.includes('could not read the dependencies of #30')));
});

test('a finished planner through the dispatcher tick copies only verified local blockers to its new local sub-issues', async () => {
  const local = (number) => forgeIssue(number, 'open', { repository: { full_name: repo } });
  const foreign = (number) => forgeIssue(number, 'open', { repository: { full_name: 'owner/other' } });
  let dependencyReads = 0;
  let split = false;
  const forgejo = fakeForgejo({
    ['GET ' + API + '/issues/26']: { ...local(26), labels: [{ name: 'ai:plan' }] },
    ['GET ' + API + '/issues/26/dependencies']: () => {
      // The label admission and the tick recheck are empty. The scheduler sees the
      // blocker in the later start snapshot, before the planner creates its children.
      if (++dependencyReads < 3) return [];
      return split ? [local(1), foreign(2), local(30), local(31), foreign(32)] : [local(1), foreign(2)];
    },
    ['GET ' + API + '/issues/1/dependencies']: [],
    ['GET ' + API + '/issues/30/dependencies']: [],
    ['GET ' + API + '/issues/31/dependencies']: [],
    ['POST ' + API + '/issues/30/dependencies']: {},
    ['POST ' + API + '/issues/31/dependencies']: {},
    ['GET ' + API + '/pulls']: [],
  });
  const openHands = fakeApi();
  const send = (url, request) =>
    String(url).startsWith('https://forge.example/') ? forgejo.send(url, request) : openHands(url, request);
  const jobs = new JobStore(join(ctx.dir, 'jobs.json'));
  await jobs.load();
  const dispatcher = createDispatcher(loadConfig(env()), jobs, send, quiet, () => ctx.clock);

  assert.equal((await dispatcher.enqueue(event('ai:plan', 26))).status, 'queued');
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  assert.equal(starts()[0].body.agent_profile_id, PLANNER);
  const planner = jobs.list('running')[0];
  assert.ok(planner?.conversation_id);
  assert.deepEqual(planner.deps_before, [1, 2]);
  assert.deepEqual(planner.local_parent_deps, [1]);
  assert.deepEqual(forgejo.wrote(), []);

  split = true;
  ctx.states[planner.conversation_id] = 'finished';
  await dispatcher.tick();

  assert.equal(jobs.list().find((job) => job.key === planner.key)?.status, 'done');
  const writes = forgejo.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/dependencies'));
  assert.deepEqual(
    writes.map(({ path, body }) => [path, body]),
    [
      [API + '/issues/30/dependencies', { index: 1, owner: 'owner', repo: 'hello' }],
      [API + '/issues/31/dependencies', { index: 1, owner: 'owner', repo: 'hello' }],
    ],
  );
});
