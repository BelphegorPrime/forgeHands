import type { JobStore } from '../store/jobs.ts';
import type { DirectConfig, ForgeEvent, Job } from '../types.ts';

/** What the planner history reads from the dispatcher, read at call time (see ./push-review.ts). */
export interface PlannerHistoryHost {
  readonly config: DirectConfig;
  readonly jobs: Pick<JobStore, 'list'>;
  issueKey(event: ForgeEvent): string;
  isPlannerLabel(label: string): boolean;
}

/**
 * Which label a ticket's next run starts with, and whether a planner's run was handed back to a worker. Only the ledger and the settings
 * are read, so the answers are the same before and after a start.
 */
export class PlannerHistory {
  private readonly host: PlannerHistoryHost;

  constructor(host: PlannerHistoryHost) {
    this.host = host;
  }

  // The worker label of the ticket's last run: the trigger that starts it again (an issue route, not a planner's label; the newest run wins).
  lastRunLabel(repository: string, issue: number): string | undefined {
    const runs = this.host.jobs
      .list()
      .filter(
        (job) =>
          job.key.startsWith(repository + '#' + issue + ':') &&
          this.host.config.routes.get(job.label)?.kind === 'issue',
      );
    return runs.at(-1)?.label;
  }

  // Prefer the previous worker on this issue. Otherwise prefer the configured normal entry route, not a fallback or escalation.
  plannerWorkerLabel(planner: Job): string | undefined {
    const prefix = this.host.issueKey(planner.event) + ':';
    const eligible = (label: string) =>
      this.host.config.routes.get(label)?.kind === 'issue' && !this.host.isPlannerLabel(label);
    const previous = this.host.jobs
      .list()
      .findLast(
        (run) =>
          run.key.startsWith(prefix) &&
          run.started !== undefined &&
          run.created <= planner.created &&
          eligible(run.label),
      );
    if (previous) return previous.label;
    if (eligible('ai:ready')) return 'ai:ready';
    const secondary = new Set(
      [...this.host.config.routes.values()].flatMap((route) => [route.fallbackTo, route.escalateTo]),
    );
    const defaults = [...this.host.config.routes.keys()].filter((label) => eligible(label) && !secondary.has(label));
    return defaults.length === 1 ? defaults[0] : undefined;
  }

  plannerReturnedToWorker(job: Job): boolean {
    const prefix = this.host.issueKey(job.event) + ':';
    return this.host.jobs
      .list()
      .some(
        (run) =>
          run !== job &&
          run.key.startsWith(prefix) &&
          run.result === 'plan_back_to_worker' &&
          run.created <= job.created,
      );
  }
}
