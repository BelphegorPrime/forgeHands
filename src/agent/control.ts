import type { ControlAction, ControlEntry, ControlScope, Job } from '../types.ts';
import type { JobStore, JobLedger } from '../store/jobs.ts';

export const CONTROL_ACTOR = 'CONTROL_TOKEN';

export function controlKey(scope: ControlScope): string {
  if (scope.repository !== undefined) return 'repository:' + scope.repository.toLowerCase();
  if (scope.route !== undefined) return 'route:' + scope.route;
  return 'global';
}

export async function applyControl(
  jobs: JobLedger,
  action: ControlAction,
  scope: ControlScope,
  reason: string,
  now: number,
): Promise<void> {
  const key = controlKey(scope);
  await jobs.commitMeta(
    'control',
    (control = {}) => {
      control[key] = { scope: key, action, since: new Date(now).toISOString(), actor: CONTROL_ACTOR, reason };
      return control;
    },
    now,
  );
}

function matches(scope: string, job: Job): boolean {
  if (scope === 'global') return true;
  if (scope.startsWith('repository:'))
    return job.event.repository.full_name.toLowerCase() === scope.slice('repository:'.length);
  if (scope.startsWith('route:')) return job.label === scope.slice('route:'.length);
  return false;
}
function activeRuns(jobs: JobLedger, scope: string): number {
  return jobs.list().filter((job) => job.status === 'running' && matches(scope, job)).length;
}
export function controlBlocks(jobs: JobLedger, job: Job): boolean {
  const records = jobs.meta.control ?? {};
  const scopes = ['global', 'repository:' + job.event.repository.full_name.toLowerCase(), 'route:' + job.label];
  return scopes.some((scope) => {
    const action = records[scope]?.action;
    return (action === 'drain' || action === 'pause') && matches(scope, job);
  });
}
export function controlSnapshot(jobs: JobLedger): ControlEntry[] {
  const records = jobs.meta.control ?? {};
  const keys = Object.keys(records)
    .filter((key) => key !== 'global')
    .sort();
  const ordered = ['global', ...keys];
  return ordered.map((scope) => {
    const record = records[scope];
    const count = activeRuns(jobs, scope);
    const state =
      !record || record.action === 'resume'
        ? 'running'
        : record.action === 'pause'
          ? 'paused'
          : count > 0
            ? 'draining'
            : 'drained';
    return {
      scope,
      state,
      active_runs: count,
      since: record?.since ?? null,
      actor: record?.actor ?? null,
      reason: record?.reason ?? null,
    };
  });
}
