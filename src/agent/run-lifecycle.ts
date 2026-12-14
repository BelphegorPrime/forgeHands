import type { Forge } from '../forge/index.ts';
import { isReleasePlanAgentJob } from '../release/plan-agent.ts';
import type { DirectConfig, ForgeEvent, Job, Json, Logger, RouteKind } from '../types.ts';
import type { Merger } from './merge.ts';
import type { RunWatcher } from './run-watcher.ts';

// What the round check after a run reads from the dispatcher: the configuration, the forge, the rounds of a pull request and the call
// to the human when they are used up.
export interface AfterRunHost {
  config(): DirectConfig;
  forge(): Forge;
  logger(): Logger;
  merger(): Pick<Merger, 'reviewOf'>;
  issueKey(event: ForgeEvent): string;
  roundKindOf(job: Job): RouteKind | undefined;
  rounds(event: ForgeEvent): number;
  roundLimit(event: ForgeEvent): number;
  roundsUsedUp(event: ForgeEvent): Promise<void>;
}

// The port the scheduling pass uses to look at a run that is going: its conversation is observed once per pass. A release plan agent is
// observed by its own poll, so the pass does not need to know which of the two a job is.
export interface RunObserver {
  observe(job: Job, now: number): Promise<boolean>;
}

export class RunLifecycle implements RunObserver {
  private readonly watcher: Pick<RunWatcher, 'poll' | 'escalateFailure' | 'failed'>;
  private readonly pollReleasePlan: (job: Job, now: number) => Promise<boolean>;
  private readonly host: AfterRunHost;

  constructor(
    watcher: Pick<RunWatcher, 'poll' | 'escalateFailure' | 'failed'>,
    pollReleasePlan: (job: Job, now: number) => Promise<boolean>,
    host: AfterRunHost,
  ) {
    this.watcher = watcher;
    this.pollReleasePlan = pollReleasePlan;
    this.host = host;
  }

  observe(job: Job, now: number): Promise<boolean> {
    return isReleasePlanAgentJob(job) ? this.pollReleasePlan(job, now) : this.watcher.poll(job, now);
  }

  escalateFailure(...args: Parameters<RunWatcher['escalateFailure']>): ReturnType<RunWatcher['escalateFailure']> {
    return this.watcher.escalateFailure(...args);
  }

  failed(...args: Parameters<RunWatcher['failed']>): ReturnType<RunWatcher['failed']> {
    return this.watcher.failed(...args);
  }

  // The last allowed round has ended. Nothing else looks at a pull request whose round pushed nothing: the next round is what would call the human
  // (enqueueOne), and no event asks for that round. So when the head the round left still has a NOT OK verdict, the human is called now, as that
  // refused start would have done. A head the round pushed is not judged here: its CI and review come next, and a NOT OK on it calls the human then.
  async checkRoundsAfterRun(job: Job): Promise<void> {
    const event = job.event;
    if (
      this.host.roundKindOf(job) === 'conflict' ||
      !this.host.config().forgeAccess ||
      !event?.pull_request ||
      this.host.rounds(event) < this.host.roundLimit(event)
    )
      return;
    try {
      const repository = event.repository.full_name;
      const pr = await this.host.forge().getPull(repository, event.pull_request.number);
      if (!pr || pr.state !== 'open' || pr.merged) return;
      const names = (pr.labels || []).map((label: Json) => label.name);
      if ([this.host.config().approvedLabel, this.host.config().blockedLabel].some((name) => names.includes(name)))
        return;
      const verdict = await this.host.merger().reviewOf(repository, event.pull_request.number, pr.head.sha);
      if (verdict.ok || (verdict.reason !== 'not_ok' && verdict.reason !== 'changes_requested')) return;
      await this.host.roundsUsedUp(event);
    } catch (error) {
      this.host.logger().error('could not check the last round of #' + event.pull_request.number + ':', error.message);
    }
  }
}
