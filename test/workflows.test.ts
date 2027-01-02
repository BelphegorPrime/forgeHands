import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRoutes } from '#src/runtime/config/routes.js';
import { parseWorkflows, type WorkflowContext } from '#src/runtime/config/workflows.js';
import { createCheckRegistry } from '#src/runtime/extensions.js';

const PLANNER = '22222222-2222-4222-8222-222222222222';
const WORKER = '33333333-3333-4333-8333-333333333333';

function routesOf(overrides: Record<string, unknown> = {}) {
  return parseRoutes(
    JSON.stringify({
      'ai:plan': { profile: PLANNER, tier: 'strong', max_iterations: 80, max_budget: 1.5 },
      'ai:ready': { profile: WORKER, tier: 'default' },
      'ai:changes': { on: 'pull_request', profile: WORKER, tier: 'default' },
      'ai:ci': { on: 'ci_failure', profile: WORKER, tier: 'default' },
      ...overrides,
    }),
  );
}

function contextOf(routes = routesOf()): WorkflowContext {
  return { routes, allowedRepos: new Set(['owner/project']), checks: createCheckRegistry() };
}

function definition(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'bugfix',
    version: 1,
    trigger: { label: 'ai:bugfix' },
    repositories: ['owner/project'],
    on_failure: 'human',
    stages: [
      { id: 'plan', route: 'ai:plan', timeout_minutes: 60 },
      { id: 'fix', route: 'ai:ready', depends_on: ['plan'], timeout_minutes: 120, retries: 1 },
    ],
    ...extra,
  };
}

function file(...definitions: Record<string, unknown>[]): Record<string, unknown> {
  return { version: 1, definitions };
}

function refused(raw: unknown, pattern: RegExp, context = contextOf()): void {
  assert.throws(() => parseWorkflows(raw, context), pattern);
}

function withStages(...stages: Record<string, unknown>[]): Record<string, unknown> {
  return file(definition({ stages }));
}

test('no workflows section means no plans, so an install without it is unchanged', () => {
  assert.equal(parseWorkflows(undefined, contextOf()), undefined);
});

test('a valid workflow compiles to its stages in execution order with the route it names', () => {
  const plans = parseWorkflows(
    file(
      definition({
        stages: [
          { id: 'docs', check: { id: 'documentation-drift', version: 1 }, depends_on: ['fix'], timeout_minutes: 5 },
          { id: 'fix', route: 'ai:ready', depends_on: ['plan'], timeout_minutes: 120, retries: 1 },
          { id: 'plan', route: 'ai:plan', timeout_minutes: 60 },
        ],
      }),
    ),
    contextOf(),
  );
  const [workflow] = plans?.definitions ?? [];
  assert.deepEqual(
    workflow?.stages.map((stage) => stage.id),
    ['plan', 'fix', 'docs'],
  );
  assert.deepEqual(workflow?.stages[0]?.route, {
    label: 'ai:plan',
    kind: 'issue',
    tier: 'strong',
    profile: PLANNER,
    maxIterations: 80,
    maxBudget: 1.5,
  });
  assert.equal(workflow?.stages[2]?.check?.id, 'documentation-drift');
  assert.equal(workflow?.stages[2]?.route, null);
  assert.equal(workflow?.onFailure, 'human');
  assert.deepEqual(workflow?.repositories, ['owner/project']);
});

test('the same definition compiles to the same plan and revision, and independent stages keep their declared order', () => {
  const raw = file(
    definition({
      stages: [
        { id: 'b', route: 'ai:ready', timeout_minutes: 9 },
        { id: 'a', route: 'ai:ready', timeout_minutes: 9 },
      ],
    }),
  );
  const first = parseWorkflows(raw, contextOf());
  const second = parseWorkflows(raw, contextOf());
  assert.deepEqual(first, second);
  assert.deepEqual(
    first?.definitions[0]?.stages.map((stage) => stage.id),
    ['b', 'a'],
  );
  assert.match(first?.definitions[0]?.revision ?? '', /^[0-9a-f]{64}$/);
});

test('a revision changes with the timeout of a stage and with the settings of the route it names', () => {
  const base = parseWorkflows(file(definition()), contextOf())?.definitions[0]?.revision;
  const longer = parseWorkflows(
    file(
      definition({
        stages: [
          { id: 'plan', route: 'ai:plan', timeout_minutes: 61 },
          { id: 'fix', route: 'ai:ready', depends_on: ['plan'], timeout_minutes: 120, retries: 1 },
        ],
      }),
    ),
    contextOf(),
  )?.definitions[0]?.revision;
  const otherTier = parseWorkflows(
    file(definition()),
    contextOf(routesOf({ 'ai:plan': { profile: PLANNER, tier: 'cheap' } })),
  )?.definitions[0]?.revision;
  assert.ok(base);
  assert.notEqual(longer, base);
  assert.notEqual(otherTier, base);
});

test('a missing LABEL_ROUTES entry or a check that is not registered stops the definition', () => {
  refused(withStages({ id: 'plan', route: 'ai:missing', timeout_minutes: 5 }), /route must name a LABEL_ROUTES entry/);
  refused(
    withStages({ id: 'gate', check: { id: 'no-such-check', version: 1 }, timeout_minutes: 5 }),
    /registered workflow check of this version/,
  );
  refused(
    withStages({ id: 'gate', check: { id: 'documentation-drift', version: 2 }, timeout_minutes: 5 }),
    /registered workflow check of this version/,
  );
});

test('a stage may not name an event, release or sensitive review route', () => {
  refused(withStages({ id: 'ci', route: 'ai:ci', timeout_minutes: 5 }), /issue or pull_request route/);
  const routes = routesOf({ 'ai:release': { on: 'release', profile: WORKER, tier: 'default' } });
  refused(
    withStages({ id: 'rel', route: 'ai:release', timeout_minutes: 5 }),
    /issue or pull_request route/,
    contextOf(routes),
  );
});

test('a stage needs exactly one of a route and a check', () => {
  refused(
    withStages({ id: 'both', route: 'ai:ready', check: { id: 'documentation-drift', version: 1 }, timeout_minutes: 5 }),
    /exactly one of route or check/,
  );
  refused(withStages({ id: 'neither', timeout_minutes: 5 }), /exactly one of route or check/);
});

test('duplicate workflow ids and duplicate stage ids are refused', () => {
  refused(file(definition(), definition()), /definition 2 \(bugfix\): is defined twice/);
  refused(
    withStages(
      { id: 'plan', route: 'ai:plan', timeout_minutes: 5 },
      { id: 'plan', route: 'ai:ready', timeout_minutes: 5 },
    ),
    /stage plan: is defined twice/,
  );
});

test('two workflows on one trigger label, or a label LABEL_ROUTES already routes, are ambiguous', () => {
  refused(
    file(definition(), definition({ id: 'feature', trigger: { label: 'AI:BUGFIX' } })),
    /trigger would be ambiguous/,
  );
  refused(file(definition({ trigger: { label: 'ai:plan' } })), /LABEL_ROUTES already routes/);
});

test('a dependency cycle is refused and the stages on it are named', () => {
  refused(
    file(
      definition({
        stages: [
          { id: 'a', route: 'ai:ready', depends_on: ['c'], timeout_minutes: 5 },
          { id: 'b', route: 'ai:ready', depends_on: ['a'], timeout_minutes: 5 },
          { id: 'c', route: 'ai:ready', depends_on: ['b'], timeout_minutes: 5 },
        ],
      }),
    ),
    /cycle between its stages \(these stages form or wait on it\): a, b, c/,
  );
  refused(withStages({ id: 'self', route: 'ai:ready', depends_on: ['self'], timeout_minutes: 5 }), /depends on itself/);
});

test('a dependency on an undefined stage is refused', () => {
  refused(withStages({ id: 'fix', route: 'ai:ready', depends_on: ['plan'], timeout_minutes: 5 }), /does not define/);
});

test('fan-out is bounded: a stage with more than four dependents, or more than four dependencies, is refused', () => {
  const dependents = ['d1', 'd2', 'd3', 'd4', 'd5'].map((id) => ({
    id,
    route: 'ai:ready',
    depends_on: ['plan'],
    timeout_minutes: 5,
  }));
  refused(
    withStages({ id: 'plan', route: 'ai:plan', timeout_minutes: 5 }, ...dependents),
    /plan has more than 4 dependents/,
  );
  const many = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, route: 'ai:ready', timeout_minutes: 5 }));
  refused(
    withStages(...many, { id: 'join', route: 'ai:ready', depends_on: ['a', 'b', 'c', 'd', 'e'], timeout_minutes: 5 }),
    /depends_on must be a list of at most 4/,
  );
});

test('the number of stages and of workflows is bounded', () => {
  const stages = Array.from({ length: 13 }, (_, index) => ({ id: `s${index}`, route: 'ai:ready', timeout_minutes: 5 }));
  refused(withStages(...stages), /needs 1 to 12 stages/);
  const definitions = Array.from({ length: 21 }, (_, index) =>
    definition({ id: `w${index}`, trigger: { label: `ai:w${index}` } }),
  );
  refused(file(...definitions), /definitions list of 1 to 20 workflows/);
});

test('retries and timeouts are bounded', () => {
  refused(
    withStages({ id: 'a', route: 'ai:ready', timeout_minutes: 5, retries: 4 }),
    /retries must be a whole number from 0 to 3/,
  );
  refused(withStages({ id: 'a', route: 'ai:ready', timeout_minutes: 0 }), /timeout_minutes from 1 to 1440/);
  refused(withStages({ id: 'a', route: 'ai:ready', timeout_minutes: 1441 }), /timeout_minutes from 1 to 1440/);
  refused(withStages({ id: 'a', route: 'ai:ready' }), /timeout_minutes from 1 to 1440/);
});

test('a repository outside ALLOWED_REPOS, or one that is not in lower case, is refused', () => {
  refused(file(definition({ repositories: ['other/repo'] })), /listed in ALLOWED_REPOS/);
  refused(file(definition({ repositories: ['Owner/Project'] })), /owner\/repo names in lower case/);
});

test('a workflow may not set CI, merge, hold, reviewer or quota policy', () => {
  for (const key of ['merge', 'hold', 'reviewers', 'quota', 'ci', 'required_checks']) {
    refused(file(definition({ [key]: { enabled: false } })), new RegExp('policy field "' + key + '"'));
  }
  refused(withStages({ id: 'a', route: 'ai:ready', timeout_minutes: 5, ci: 'skip' }), /policy field "ci"/);
});

test('an unknown field is refused without echoing its name', () => {
  refused(file(definition({ run_script: 'echo' })), /has an unsupported field/);
  const pasted = 'sk-abcdefghijklmnop';
  assert.throws(
    () => parseWorkflows(file(definition({ [pasted]: 1 })), contextOf()),
    (error: Error) => /has an unsupported field/.test(error.message) && !error.message.includes(pasted),
  );
});

test('a credential, a token-shaped value or an expression is refused, and the value is not repeated', () => {
  const token = 'ghp_abcdefghijklmnop';
  assert.throws(
    () => parseWorkflows(file(definition({ description: token })), contextOf()),
    (error: Error) => /looks like a credential/.test(error.message) && !error.message.includes(token),
  );
  refused(file(definition({ api_token: 'x' })), /looks like a credential/);
  refused(withStages({ id: 'a', route: '${PLANNER}', timeout_minutes: 5 }), /has a value with an expression/);
  refused(
    withStages(
      { id: 'a', route: 'ai:ready', timeout_minutes: 5, retries: 0 },
      { id: 'b', route: 'ai:ready', timeout_minutes: 5, depends_on: [`$(curl)`] },
    ),
    /has a value with an expression/,
  );
});

test('a token-shaped route name is refused as a credential and is not repeated', () => {
  const token = 'ghp_abcdefghijklmnop';
  assert.throws(
    () => parseWorkflows(file(withStages({ id: 'a', route: token, timeout_minutes: 5 })), contextOf()),
    (error: Error) => /looks like a credential/.test(error.message) && !error.message.includes(token),
  );
});

test('the version and the escalation of the section are fixed to what this version supports', () => {
  refused({ version: 2, definitions: [definition()] }, /needs version: 1/);
  refused(file(definition({ on_failure: 'stop' })), /needs on_failure: human/);
  refused({ version: 1, definitions: [] }, /definitions list of 1 to 20/);
});
