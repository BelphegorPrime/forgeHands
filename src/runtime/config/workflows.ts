import { createHash } from 'node:crypto';
import type { Route } from '../../types.ts';
import type { CompiledStage, CompiledWorkflow, WorkflowPlans, WorkflowRouteRef } from '../../types/workflow.ts';
import type { PinnedCheck } from '../../types/factory.ts';
import { isRecord } from '../../utils/records.ts';
import type { CheckRegistry } from '../extensions.ts';
import { REPO } from './primitives.ts';

// The workflows section of the trusted config file (docs/adr/workflow-schema.md). It is operator policy: only the file supplies it, so a
// repository, an issue or an agent cannot reach it. Nothing runs a workflow yet. This module checks a definition and compiles it into a fixed
// plan with a revision, so a bad graph stops the start and names the entry at fault without repeating a value from the file.

export type WorkflowContext = {
  /** The LABEL_ROUTES of this start. A stage may refer only to one of them, and a trigger may not share its label. */
  routes: ReadonlyMap<string, Route>;
  /** ALLOWED_REPOS of this start, in lower case. A workflow names only these repositories. */
  allowedRepos: ReadonlySet<string>;
  /** The built-in workflow checks. A check stage selects one of them by id and version. */
  checks: CheckRegistry;
};

export const WORKFLOW_VERSION = 1;
const MAX_DEFINITIONS = 20;
const MAX_STAGES = 12;
const MAX_REPOSITORIES = 20;
// A stage waits for at most this many stages, and is waited for by at most this many, so the fan-out of every graph is bounded.
const MAX_FANOUT = 4;
const MAX_RETRIES = 3;
const MAX_TIMEOUT_MINUTES = 1440;
const ID = /^[a-z][a-z0-9-]{0,62}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9:_./-]{0,99}$/;
// A field whose name suggests a secret is refused by name: secrets of the process stay in the environment.
const CREDENTIAL_KEY = /token|secret|passw|credential|api[_-]?key|auth|cookie/i;
// Known token shapes, and template or shell syntax. A definition is data, so none of these may appear in a value.
const CREDENTIAL_VALUE = /(?:gh[pousr]_|glpat-|sk-|xox[abp]-)[A-Za-z0-9_-]{8,}/;
const EXPRESSION = /\$\{|\{\{|\$\(|`|<%|\beval\(/;
// Policy that a workflow may never set. They are named in the refusal, so the operator sees why the field is not allowed.
const POLICY_KEYS = [
  'ci',
  'merge',
  'hold',
  'reviewers',
  'security_reviewers',
  'quota',
  'policy',
  'allowed_senders',
  'allowed_repos',
  'required_checks',
  'two_keys',
  'human_login',
];
const TOP_KEYS = ['version', 'definitions'];
const DEFINITION_KEYS = ['id', 'version', 'trigger', 'repositories', 'on_failure', 'stages'];
const TRIGGER_KEYS = ['label'];
const STAGE_KEYS = ['id', 'route', 'check', 'depends_on', 'timeout_minutes', 'retries'];
const CHECK_KEYS = ['id', 'version'];
// Only work routes start a stage. Event routes, and the release and sensitive review routes, keep their own gates.
const STAGE_ROUTE_KINDS: readonly string[] = ['issue', 'pull_request'];

function fail(where: string, reason: string): never {
  throw new Error('workflows' + (where ? ' ' + where : '') + ': ' + reason);
}

function wholeIn(value: unknown, min: number, max: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
}

function checkKeys(entry: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(entry)) {
    if (CREDENTIAL_KEY.test(key))
      fail(where, 'has a field that looks like a credential; credentials stay in the environment');
    if (POLICY_KEYS.includes(key))
      fail(where, `sets the policy field "${key}"; a workflow cannot loosen CI, merge, hold, reviewer or quota policy`);
    if (!allowed.includes(key)) fail(where, 'has an unsupported field');
  }
}

// Every string of a definition is checked, so a template or a pasted token is refused wherever it sits.
function scanValues(value: unknown, where: string): void {
  if (typeof value === 'string') {
    if (CREDENTIAL_VALUE.test(value))
      fail(where, 'has a value that looks like a credential; credentials stay in the environment');
    if (EXPRESSION.test(value)) fail(where, 'has a value with an expression; workflow definitions are static data');
  } else if (Array.isArray(value)) {
    for (const item of value) scanValues(item, where);
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) scanValues(item, where);
  }
}

function stageIdList(value: unknown, where: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_FANOUT)
    fail(where, `depends_on must be a list of at most ${MAX_FANOUT} stage ids`);
  const ids = value.map((item) => {
    if (typeof item !== 'string' || !ID.test(item)) fail(where, 'depends_on must name stage ids');
    return item;
  });
  if (new Set(ids).size !== ids.length) fail(where, 'depends_on lists a stage twice');
  return ids.sort();
}

function parseRepositories(value: unknown, where: string, allowed: ReadonlySet<string>): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_REPOSITORIES)
    fail(where, `needs 1 to ${MAX_REPOSITORIES} repositories`);
  const repositories = value.map((item) => {
    if (typeof item !== 'string' || !REPO.test(item))
      fail(where, 'repositories must be owner/repo names in lower case');
    if (!allowed.has(item)) fail(where, 'repositories must be listed in ALLOWED_REPOS');
    return item;
  });
  if (new Set(repositories).size !== repositories.length) fail(where, 'lists a repository twice');
  return repositories.sort();
}

// A stage names either a LABEL_ROUTES entry of a work kind, or a registered check. The name is the operator's own, so it is never echoed.
function routeReference(value: unknown, where: string, context: WorkflowContext): WorkflowRouteRef {
  const route = typeof value === 'string' ? context.routes.get(value) : undefined;
  if (typeof value !== 'string' || !route) fail(where, 'route must name a LABEL_ROUTES entry');
  if (!STAGE_ROUTE_KINDS.includes(route.kind))
    fail(
      where,
      'route must be an issue or pull_request route; event, release and sensitive review routes keep their own gates',
    );
  return {
    label: value,
    kind: route.kind as WorkflowRouteRef['kind'],
    tier: route.tier,
    profile: route.profile,
    maxIterations: route.maxIterations,
    maxBudget: route.maxBudget,
  };
}

function checkReference(value: unknown, where: string, context: WorkflowContext): PinnedCheck {
  if (!isRecord(value)) fail(where, 'check must be a mapping with id and version');
  checkKeys(value, CHECK_KEYS, where);
  const { id, version } = value;
  if (typeof id !== 'string' || !ID.test(id) || !wholeIn(version, 1, Number.MAX_SAFE_INTEGER))
    fail(where, 'check needs an id and a whole-number version');
  try {
    return context.checks.select({ id, version }, 'operator');
  } catch {
    // The registry's own message names the check, which the operator wrote, but it is not the reason a stage fails here.
    return fail(where, 'check is not a registered workflow check of this version');
  }
}

function compileStages(entries: unknown[], name: string, context: WorkflowContext): CompiledStage[] {
  const stages: CompiledStage[] = [];
  const ids = new Set<string>();
  entries.forEach((entry, index) => {
    const position = `${name}, stage ${index + 1}`;
    if (!isRecord(entry)) fail(position, 'must be a mapping');
    scanValues(entry, position);
    checkKeys(entry, STAGE_KEYS, position);
    const id = entry.id;
    if (typeof id !== 'string' || !ID.test(id)) fail(position, 'needs an id of lowercase letters, digits and dashes');
    const where = `${name}, stage ${id}`;
    if (ids.has(id)) fail(where, 'is defined twice');
    ids.add(id);
    if ((entry.route === undefined) === (entry.check === undefined)) fail(where, 'needs exactly one of route or check');
    const timeout = entry.timeout_minutes;
    if (!wholeIn(timeout, 1, MAX_TIMEOUT_MINUTES))
      fail(where, `needs timeout_minutes from 1 to ${MAX_TIMEOUT_MINUTES}`);
    const retries = entry.retries ?? 0;
    if (!wholeIn(retries, 0, MAX_RETRIES)) fail(where, `retries must be a whole number from 0 to ${MAX_RETRIES}`);
    stages.push({
      id,
      route: entry.route === undefined ? null : routeReference(entry.route, where, context),
      check: entry.check === undefined ? null : checkReference(entry.check, where, context),
      dependsOn: stageIdList(entry.depends_on, where),
      timeoutMinutes: timeout,
      retries,
    });
  });
  const dependents = new Map<string, number>();
  for (const stage of stages) {
    const where = `${name}, stage ${stage.id}`;
    for (const dependency of stage.dependsOn) {
      if (dependency === stage.id) fail(where, 'depends on itself');
      if (!ids.has(dependency)) fail(where, 'depends on a stage that this workflow does not define');
      dependents.set(dependency, (dependents.get(dependency) ?? 0) + 1);
    }
  }
  for (const [id, count] of dependents)
    if (count > MAX_FANOUT) fail(name, `stage ${id} has more than ${MAX_FANOUT} dependents`);
  return stages;
}

// Stages run once their dependencies are done. Among the ready ones the first declared goes first, so one graph has one order.
function executionOrder(stages: CompiledStage[], name: string): CompiledStage[] {
  const done = new Set<string>();
  const pending = [...stages];
  const ordered: CompiledStage[] = [];
  while (pending.length > 0) {
    const next = pending.findIndex((stage) => stage.dependsOn.every((dependency) => done.has(dependency)));
    if (next === -1)
      fail(
        name,
        'has a cycle between its stages (these stages form or wait on it): ' +
          pending.map((stage) => stage.id).join(', '),
      );
    const [stage] = pending.splice(next, 1) as [CompiledStage];
    done.add(stage.id);
    ordered.push(stage);
  }
  return ordered;
}

// The revision covers everything the plan fixes: the trigger, the repositories, and each stage with the route settings and the pinned check
// it uses. A change to any of them gives another revision, so a run can be matched to the exact plan it started with.
function revisionOf(workflow: Omit<CompiledWorkflow, 'revision'>): string {
  const canonical = JSON.stringify([
    workflow.id,
    workflow.version,
    workflow.trigger.label,
    workflow.repositories,
    workflow.onFailure,
    workflow.stages.map((stage) => [
      stage.id,
      stage.route && [
        stage.route.label,
        stage.route.kind,
        stage.route.tier,
        stage.route.profile,
        stage.route.maxIterations,
        stage.route.maxBudget,
      ],
      stage.check && [stage.check.id, stage.check.version, stage.check.revision],
      stage.dependsOn,
      stage.timeoutMinutes,
      stage.retries,
    ]),
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

function compileDefinition(
  entry: Record<string, unknown>,
  position: string,
  context: WorkflowContext,
): CompiledWorkflow {
  scanValues(entry, position);
  checkKeys(entry, DEFINITION_KEYS, position);
  const id = entry.id;
  if (typeof id !== 'string' || !ID.test(id)) fail(position, 'needs an id of lowercase letters, digits and dashes');
  const name = `${position} (${id})`;
  if (!wholeIn(entry.version, 1, Number.MAX_SAFE_INTEGER))
    fail(name, 'needs a version that is a whole number of at least 1');
  if (!isRecord(entry.trigger)) fail(name, 'needs a trigger with a label');
  checkKeys(entry.trigger, TRIGGER_KEYS, name + ', trigger');
  const label = entry.trigger.label;
  if (typeof label !== 'string' || !LABEL.test(label))
    fail(name, 'needs a trigger label of letters, digits and the signs : _ . / -');
  // A label that LABEL_ROUTES also routes would start the legacy route and this workflow on the same event.
  if ([...context.routes.keys()].some((route) => route.toLowerCase() === label.toLowerCase()))
    fail(name, 'has a trigger label that LABEL_ROUTES already routes; the trigger would be ambiguous');
  const repositories = parseRepositories(entry.repositories, name, context.allowedRepos);
  // A workflow's only failure path is a human; a silent stop or a retry of the whole run is not a choice this version offers.
  if (entry.on_failure !== 'human') fail(name, 'needs on_failure: human, the only escalation this version supports');
  if (!Array.isArray(entry.stages) || entry.stages.length === 0 || entry.stages.length > MAX_STAGES)
    fail(name, `needs 1 to ${MAX_STAGES} stages`);
  const stages = executionOrder(compileStages(entry.stages, name, context), name);
  const workflow = {
    id,
    version: entry.version as number,
    trigger: { label },
    repositories,
    onFailure: 'human' as const,
    stages,
  };
  return { ...workflow, revision: revisionOf(workflow) };
}

/**
 * Reads the workflows section of the trusted config file. An absent section is undefined, so an install without it keeps its behaviour.
 * Every problem stops the start (or refuses a reload) and names the definition or stage at fault, never a value from the file.
 */
export function parseWorkflows(raw: unknown, context: WorkflowContext): WorkflowPlans | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) fail('', 'must be a mapping with version and definitions');
  checkKeys(raw, TOP_KEYS, '');
  if (raw.version !== WORKFLOW_VERSION) fail('', 'needs version: 1');
  if (!Array.isArray(raw.definitions) || raw.definitions.length === 0 || raw.definitions.length > MAX_DEFINITIONS)
    fail('', `needs a definitions list of 1 to ${MAX_DEFINITIONS} workflows`);
  const ids = new Set<string>();
  const triggers = new Set<string>();
  const definitions: CompiledWorkflow[] = [];
  raw.definitions.forEach((entry: unknown, index) => {
    const position = `definition ${index + 1}`;
    if (!isRecord(entry)) fail(position, 'must be a mapping');
    const definition = compileDefinition(entry, position, context);
    const name = `${position} (${definition.id})`;
    if (ids.has(definition.id)) fail(name, 'is defined twice');
    ids.add(definition.id);
    // Two workflows on one label would both start for the same event, so the label is unique across them.
    const key = definition.trigger.label.toLowerCase();
    if (triggers.has(key)) fail(name, 'has a trigger label that another workflow uses; the trigger would be ambiguous');
    triggers.add(key);
    definitions.push(definition);
  });
  return { version: WORKFLOW_VERSION, definitions };
}
