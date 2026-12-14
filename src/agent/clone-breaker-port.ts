import { CLONE_BREAKER_STATES, known, metrics } from '../metrics.ts';
import type { Notifier } from '../notify/index.ts';
import { immediateMessage } from '../notify/texts.ts';
import type { CloneBreaker, CloneFailureReport, CloneTrialOutcome } from './clone-breaker.ts';
import type { BreakerState, DirectConfig, Logger } from '../types.ts';

/** What the clone breaker's wrappers need from the dispatcher, read at call time (see ./push-review.ts). */
export interface CloneBreakerPortHost {
  readonly config: DirectConfig;
  readonly cloneBreaker: CloneBreaker;
  readonly notifier: Notifier;
  readonly logger: Logger;
}

/**
 * The shared clone breaker: one sandbox outage holds every new start until one trial succeeds. Each change is written in order, and the
 * incident's one hand-over is claimed and sent when the breaker opens from closed.
 */
export class CloneBreakerPort {
  private readonly host: CloneBreakerPortHost;
  private mutations: Promise<void> = Promise.resolve();

  constructor(host: CloneBreakerPortHost) {
    this.host = host;
  }

  // One confirmed clone failure; when it opens the breaker from closed, the incident's one hand-over is claimed and sent.
  reportCloneFailure(report: CloneFailureReport, repository: string): Promise<boolean> {
    return this.mutateCloneBreaker(() => this.host.cloneBreaker.reportFailure(report), repository);
  }
  admitCloneTrial(owner: string): Promise<boolean> {
    return this.mutateCloneBreaker(() => this.host.cloneBreaker.admitTrial(owner));
  }
  confirmCloneTrial(owner: string, conversation: string): Promise<boolean> {
    return this.mutateCloneBreaker(() => this.host.cloneBreaker.confirmTrial(owner, conversation));
  }
  abandonCloneTrial(owner: string): Promise<boolean> {
    return this.mutateCloneBreaker(() => this.host.cloneBreaker.abandonTrial(owner));
  }
  settleCloneTrial(conversation: string, outcome: CloneTrialOutcome): Promise<boolean> {
    return this.mutateCloneBreaker(() => this.host.cloneBreaker.settleTrial(conversation, outcome));
  }

  // Keep snapshots and the claim together: a ledger write yields before the mutation returns.
  private mutateCloneBreaker(mutate: () => Promise<boolean>, reportRepository?: string): Promise<boolean> {
    const result = this.mutations.then(async () => {
      const from = this.host.cloneBreaker.state();
      const changed = await mutate();
      const to = this.host.cloneBreaker.state();
      this.cloneTransition(from, to);
      // Any report while open may claim: the claim is idempotent per incident and is retried when an earlier ledger write failed.
      if (reportRepository !== undefined && to === 'open' && (await this.host.cloneBreaker.claimNotification())) {
        this.tellCloneBreaker(reportRepository);
      }
      return changed;
    });
    this.mutations = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private cloneTransition(from: BreakerState, to: BreakerState): void {
    if (from === to) return;
    metrics.inc('forgehands_clone_breaker_transitions_total', {
      from: known(from, CLONE_BREAKER_STATES),
      to: known(to, CLONE_BREAKER_STATES),
    });
  }

  // One hand-over per incident: the claim is durable, so a restart or a reopen sends nothing.
  private tellCloneBreaker(repository: string): void {
    if (!this.host.notifier.wants('handover')) return;
    this.host.notifier.notify(
      immediateMessage(this.host.config.notify.language, 'handover', {
        repository,
        number: 0,
        title: 'ForgeHands: new starts are paused',
        why: 'clone_breaker',
      }),
      repository,
    );
  }
}
