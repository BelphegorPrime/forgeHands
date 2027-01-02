import type { PinnedCheck } from './factory.ts';

/** A stage that names a LABEL_ROUTES entry: the route as the operator configured it, copied into the plan. */
export type WorkflowRouteRef = {
  label: string;
  kind: 'issue' | 'pull_request';
  tier: string;
  profile: string;
  maxIterations: number;
  maxBudget: number | null;
};

/** One stage of a compiled workflow. Exactly one of `route` and `check` is set. */
export type CompiledStage = {
  id: string;
  route: WorkflowRouteRef | null;
  check: PinnedCheck | null;
  /** The stages this one waits for, sorted. */
  dependsOn: string[];
  timeoutMinutes: number;
  retries: number;
};

/** A validated workflow definition. Its stages are in execution order, and its revision is a SHA-256 of that plan. */
export type CompiledWorkflow = {
  id: string;
  version: number;
  revision: string;
  trigger: { label: string };
  repositories: string[];
  onFailure: 'human';
  stages: CompiledStage[];
};

/** The workflows section of the trusted config file, validated and compiled at startup. */
export type WorkflowPlans = {
  version: 1;
  definitions: CompiledWorkflow[];
};
