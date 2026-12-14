/** A per-instance snapshot. File overrides never mutate process.env or the true secret source. */
export interface EnvironmentService {
  readonly values: Readonly<NodeJS.ProcessEnv>;
}

export function createEnvironmentService(env: NodeJS.ProcessEnv): EnvironmentService {
  return Object.freeze({ values: Object.freeze({ ...env }) });
}
