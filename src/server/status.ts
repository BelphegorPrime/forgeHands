import { attemptAnalytics } from '../agent/attempt-analytics.ts';
import { controlSnapshot } from '../agent/control.ts';
import { limitsSnapshot, runtimeLimitSnapshot } from '../agent/control-limits.ts';
import { notifyChannels } from '../notify/config.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { DirectConfig } from '../types.ts';
import { logicalFactoryUsage } from '../agent/logical-factories.ts';
import { DECISION_DEFAULT_LIMIT, decisionInboxSnapshot, humanBlockerItems } from './decision-inbox.ts';
import { buildFactory } from './factory.ts';
import { breakersSection } from './status/breakers.ts';
import type { StatusInputs } from './status/inputs.ts';
import { expensiveIssues, humanWaitRows, issueRows, mostExpensiveOpenIssues, needsHumanRows } from './status/jobs.ts';
import { summarySection } from './status/tiers.ts';
import type { RiskAssessment, Status } from './status/types.ts';

export type { StatusHost, StatusInputs } from './status/inputs.ts';
export { statusInputsOf } from './status/inputs.ts';
export type { HumanWaitInput } from './status/jobs.ts';
export { expensiveIssues, humanWaitRows, issueUsage } from './status/jobs.ts';
// The public entry of the status page: the data of /status.json and /api/dashboard is assembled here from the sections under status/,
// the HTML comes from status/render.ts. The names other modules and tests import stay available from this file.
export { renderStatus } from './status/render.ts';
export type * from './status/types.ts';

// The dashboard shows a bounded, newest-first set of last-assessed snapshots. A record whose policy revision is no longer
// configured for its repository is omitted rather than shown as if it still applied; the status endpoint never reads a forge.
export const RISK_ASSESSMENTS_LIMIT = 20;

export function riskAssessments(
  config: DirectConfig,
  jobs: JobLedger,
  limit = RISK_ASSESSMENTS_LIMIT,
): RiskAssessment[] {
  const rows: RiskAssessment[] = [];
  for (const record of jobs.riskRecords.values()) {
    const policy = config.mergePolicy.get(record.repository)?.risk;
    if (!policy || policy.revision !== record.policyRevision) continue;
    const assessedAt = new Date(record.assessedAt);
    if (!Number.isFinite(assessedAt.getTime())) continue;
    rows.push({
      repository: record.repository,
      pull_request: record.pullRequest,
      head: record.head,
      merge_base: record.mergeBase,
      assessed_at: assessedAt.toISOString(),
      policy_revision: record.policyRevision,
      mode: record.mode,
      severity: record.severity,
      matched_rule_ids: [...record.matchedRuleIds],
      required_checks: [...record.gates.requiredChecks],
      migration_proof_checks: [...record.gates.migrationProofChecks],
      security_review: record.gates.securityReview,
      human: record.gates.human,
      missing_evidence: [...record.missingEvidence],
    });
  }
  return rows
    .sort(
      (a, b) =>
        b.assessed_at.localeCompare(a.assessed_at) ||
        a.repository.localeCompare(b.repository) ||
        a.pull_request - b.pull_request,
    )
    .slice(0, Math.max(0, limit));
}

export function buildStatus(inputs: StatusInputs): Status {
  const { config, jobs, now = Date.now(), dry, waiting = [], workspace = null } = inputs;
  const runtimeLimits = runtimeLimitSnapshot(config, jobs, now);
  const decisions = jobs.listDecisions();
  const limits = limitsSnapshot(config, jobs, now);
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
      // Only with a configured logical factory, so a legacy install's status does not change.
      ...(config.factoryProfiles?.logicalFactories.length
        ? { logical_factories: logicalFactoryUsage(config.factoryProfiles, jobs.list(), now) }
        : {}),
    },
    ...breakersSection(config, jobs, now),
    summary: summarySection(config, jobs, now),
    decision_inbox: decisionInboxSnapshot(
      config,
      decisions,
      now,
      DECISION_DEFAULT_LIMIT,
      humanBlockerItems(config, jobs, decisions, now),
    ),
    attempt_analytics: attemptAnalytics(jobs, now, config.allowedRepos, {
      routes: new Set(config.routes.keys()),
      models: config.attemptPublicModels,
    }),
    issues,
    expensive: expensiveIssues(issues),
    most_expensive_open_issues: mostExpensiveOpenIssues(issues),
    risk_assessments: riskAssessments(config, jobs),
    hidden,
    control: {
      scopes: controlSnapshot(jobs),
      ...(config.controlToken ? { runtime_limits: runtimeLimits } : {}),
      limits,
    },
    waiting_for_human: humanWaitRows(config, jobs, waiting),
    needs_human: needsHumanRows(config, jobs),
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
