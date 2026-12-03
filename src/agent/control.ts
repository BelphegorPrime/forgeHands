import type { ControlAction, ControlScope } from '../types.ts';
import type { JobStore } from '../store/jobs.ts';

export const CONTROL_ACTOR = 'CONTROL_TOKEN';

export function controlKey(scope: ControlScope): string {
  if (scope.repository !== undefined) return 'repository:' + scope.repository.toLowerCase();
  if (scope.route !== undefined) return 'route:' + scope.route;
  return 'global';
}

export async function applyControl(jobs: JobStore, action: ControlAction, scope: ControlScope, reason: string, now: number): Promise<void> {
  const key = controlKey(scope);
  const existed = jobs.meta.control !== undefined;
  const previous = jobs.meta.control?.[key];
  if (!jobs.meta.control) jobs.meta.control = {};
  jobs.meta.control[key] = { scope: key, action, since: new Date(now).toISOString(), actor: CONTROL_ACTOR, reason };
  try {
    await jobs.persist(now);
  } catch (error) {
    if (previous === undefined) delete jobs.meta.control[key];
    else jobs.meta.control[key] = previous;
    if (!existed) delete jobs.meta.control;
    throw error;
  }
}
