import { attemptAnalytics } from '../agent/attempt-analytics.ts';
import { controlSnapshot } from '../agent/control.ts';
import { runtimeLimitSnapshot } from '../agent/control-limits.ts';
import { notifyChannels } from '../notify/config.ts';
import { buildFactory } from './factory.ts';
import { breakersSection } from './status/breakers.ts';
import type { StatusInputs } from './status/inputs.ts';
import { expensiveIssues, humanWaitRows, issueRows } from './status/jobs.ts';
import { summarySection } from './status/tiers.ts';
import type { Status } from './status/types.ts';

export type { StatusHost, StatusInputs } from './status/inputs.ts';
export { statusInputsOf } from './status/inputs.ts';
export type { HumanWaitInput } from './status/jobs.ts';
export { expensiveIssues, humanWaitRows, issueUsage } from './status/jobs.ts';
// The public entry of the status page: the data of /status.json and /api/dashboard is assembled here from the sections under status/,
// the HTML comes from status/render.ts. The names other modules and tests import stay available from this file.
export { renderStatus } from './status/render.ts';
export type * from './status/types.ts';

export function buildStatus(inputs: StatusInputs): Status {
  const { config, jobs, now = Date.now(), dry, waiting = [], workspace = null } = inputs;
  const runtimeLimits = runtimeLimitSnapshot(config, jobs, now);
  const { issues, hidden, closed } = issueRows({
    config,
    jobs,
    now,
    all: inputs.all,
    workspace,
    decisions: inputs.decisions,
  });
  return {
    generated: new Date(now).toISOString(),
    dry_run: config.dryRun
      ? {
          repositories: config.dryRunRepos.size ? [...config.dryRunRepos] : 'all',
          would_write: dry?.writes.slice(-50) || [],
        }
      : null,
    notify: {
      channels: notifyChannels(config.notify),
      immediate: config.notify.immediate,
      digest: config.notify.digest,
    },
    limits: {
      running: jobs.list('running').length,
      max_concurrent: runtimeLimits.effective.max_concurrent,
      max_rounds: config.maxRounds,
      max_runs_per_hour: runtimeLimits.effective.max_runs_per_hour,
    },
    ...breakersSection(config, jobs, now),
    summary: summarySection(config, jobs, now),
    attempt_analytics: attemptAnalytics(jobs, now, config.allowedRepos, {
      routes: new Set(config.routes.keys()),
      models: config.attemptPublicModels,
    }),
    issues,
    expensive: expensiveIssues(issues),
    hidden,
    control: { scopes: controlSnapshot(jobs), ...(config.controlToken ? { runtime_limits: runtimeLimits } : {}) },
    waiting_for_human: humanWaitRows(config, jobs, waiting),
    workspace,
    factory: buildFactory(config, jobs, issues, closed, inputs.preflight ?? null),
    ...(inputs.idle
      ? {
          idle: {
            since: new Date(inputs.idle.since).toISOString(),
            reasons: inputs.idle.reasons,
            quota_tiers: inputs.idle.tiers,
            cycles: inputs.idle.cycles,
          },
        }
      : {}),
  };
}
