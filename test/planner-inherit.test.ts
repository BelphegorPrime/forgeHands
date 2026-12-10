// @ts-nocheck -- fixtures and fakes are deliberately loose (see test/plan-answers.test.ts)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InheritDeps } from '../src/agent/inherit-deps.ts';

const config = { forgejo: true, dryRun: false, dryRunRepos: new Set(), operatorLabel: 'needs:operator' };
const hooks = {
  created: (job, deps) => deps.filter((d) => d.number >= 30),
  isPlanner: (label) => label === 'ai:plan',
};
const job = {
  status: 'done',
  label: 'ai:plan',
  parent_deps: [1],
  event: { repository: { full_name: 'owner/hello' }, issue: { number: 26 } },
};

function issue(number, state = 'open', labels = []) {
  return { number, state, labels };
}

function setup(dependencies, failingIssue?, options = {}) {
  const calls = [];
  const messages = [];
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
  assert.equal(await inherit.afterPlanner({ ...job, parent_deps: [1, 32] }), 1);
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
  assert.equal(await noParentDeps.inherit.afterPlanner({ ...job, parent_deps: [] }), 0);
  assert.deepEqual(noParentDeps.calls, []);
});

test('every open sub-issue gets the open dependencies', async () => {
  const { inherit, calls } = setup(new Map([[26, [issue(30), issue(31)]]]));
  assert.equal(await inherit.afterPlanner(job), 2);
  assert.deepEqual(calls, [[30, 1], [31, 1]]);
});
