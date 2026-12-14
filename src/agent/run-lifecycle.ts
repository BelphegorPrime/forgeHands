import { isReleasePlanAgentJob } from '../release/plan-agent.ts';
import type { Job } from '../types.ts';
import type { RunWatcher } from './run-watcher.ts';

// The port the scheduling pass uses to look at a run that is going: its conversation is observed once per pass. A release plan agent is
// observed by its own poll, so the pass does not need to know which of the two a job is.
export interface RunObserver {
  observe(job: Job, now: number): Promise<boolean>;
}

export class RunLifecycle implements RunObserver {
  private readonly watcher: Pick<RunWatcher, 'poll'>;
  private readonly pollReleasePlan: (job: Job, now: number) => Promise<boolean>;

  constructor(watcher: Pick<RunWatcher, 'poll'>, pollReleasePlan: (job: Job, now: number) => Promise<boolean>) {
    this.watcher = watcher;
    this.pollReleasePlan = pollReleasePlan;
  }

  observe(job: Job, now: number): Promise<boolean> {
    return isReleasePlanAgentJob(job) ? this.pollReleasePlan(job, now) : this.watcher.poll(job, now);
  }
}
