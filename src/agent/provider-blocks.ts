import { createHash } from 'node:crypto';
import { isDry } from '../dry.ts';
import type { Forge } from '../forge/index.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { DirectConfig, ForgeEvent, Job, Logger, ProviderBlockRecord } from '../types.ts';
import type { PullRequest } from '../types/forge.ts';
import { type HandOverOptions, type HandoverTarget, targetOf } from './handover.ts';
import type { ProviderBreaker } from './provider-breaker.ts';
import {
  type OwnedProviderBlock,
  ProviderRecovery,
  type ProviderRecoveryObservation,
  type ProviderRecoveryPort,
  providerReleaseKey,
} from './provider-recovery.ts';

// The map without one key; an empty map becomes undefined so that the ledger key is removed.
function without<T>(map: Record<string, T> | undefined, key: string): Record<string, T> | undefined {
  const { [key]: _gone, ...rest } = map ?? {};
  return Object.keys(rest).length ? rest : undefined;
}

export interface ProviderBlocksHost {
  config: DirectConfig;
  forge: Forge;
  jobs: JobLedger;
  breaker: Pick<ProviderBreaker, 'snapshot' | 'recoveryClosedAt' | 'lastFailureAt'>;
  logger: Logger;
  now: () => number;
  // The hand-over of the dispatcher (handOver through the dispatcher's deps): it writes the comment and puts the blocked label back.
  handOverTarget: (target: HandoverTarget, text: string, options: HandOverOptions) => Promise<boolean>;
  /** The one way to hand a ticket to a human (the dispatcher's markForHuman, which goes through handOver). */
  markForHuman: (event: ForgeEvent, text: string, reason: string) => Promise<void>;
}

// Records the provider blocks ForgeHands puts on tickets and releases them once their tier has recovered. A block is owned only when
// the label event that set it is the newest one on the subject and was written by the authenticated ForgeHands account; anything else
// stays with the human.
export class ProviderBlocks implements ProviderRecoveryPort {
  private readonly host: ProviderBlocksHost;
  private readonly recovery: ProviderRecovery;

  constructor(host: ProviderBlocksHost) {
    this.host = host;
    // The switch is PROVIDER_BLOCK_RELEASE. The release writes only when the forge gives the complete evidence, and a dry-run repository never writes.
    // The release is on in every instance: it writes only when the forge gives the complete evidence, and a dry-run repository never writes.
    const { quietMs, maxReleases } = host.config.providerBlocks;
    this.recovery = new ProviderRecovery({
      enabled: host.config.providerBlocks.release,
      isDry: (repository) => isDry(host.config, repository),
      now: host.now,
      port: this,
      quietMs,
      maxReleases,
    });
  }

  // The newest label event id of the job's subject, read before the hand-over. Null when the forge cannot say: nothing is recorded then.
  async watermark(job: Job): Promise<number | null> {
    const target = targetOf(job.event);
    try {
      const events = await this.host.forge.labelEvents?.(
        target.repository,
        target.number,
        target.pullRequest ? 'pull' : 'issue',
      );
      if (!events) return null;
      return events.at(-1)?.id ?? 0;
    } catch {
      return null;
    }
  }

  // Called right after the hand-over of a job whose provider retries ran out, with the watermark read before it. Records the block only
  // when this hand-over added the blocked label itself: the newest label event is a new add of that label by the authenticated ForgeHands
  // account. A label that was already on the ticket from an earlier block is not taken for this one.
  async record(job: Job, tier: string, watermark: number): Promise<boolean> {
    const { config, forge, jobs, logger } = this.host;
    // With PROVIDER_BLOCK_RELEASE off no block is recorded, so nothing is ever released; the existing records stay as they are.
    if (!config.providerBlocks.release) return false;
    const target = targetOf(job.event);
    const subject = target.pullRequest ? 'pull' : 'issue';
    try {
      const actor = (await forge.agentLogin?.()) ?? null;
      if (!actor) return false;
      const events = (await forge.labelEvents?.(target.repository, target.number, subject)) ?? null;
      const latest = events?.at(-1);
      if (
        !latest ||
        latest.id <= watermark ||
        latest.action !== 'add' ||
        latest.label !== config.blockedLabel ||
        latest.actor !== actor
      )
        return false;
      const head = subject === 'pull' ? (await forge.getPull(target.repository, target.number)).head.sha : null;
      const block: ProviderBlockRecord = {
        repository: target.repository,
        number: target.number,
        subject,
        job: job.id,
        tier,
        route: job.label,
        head,
        label: latest.label,
        actor,
        addId: latest.id,
        addedAt: latest.at,
        // The job's earlier releases carry over: the cap counts a job's releases, not one block's.
        releases: job.provider_releases ?? 0,
      };
      const key = providerReleaseKey(block);
      await jobs.commitMeta('provider_blocks', (draft) => ({ ...draft, [key]: block }), this.host.now());
      return true;
    } catch (error) {
      logger.error('provider block: could not record the block of', job.key + ':', (error as Error)?.message);
      return false;
    }
  }

  // One pass: the recorded blocks whose tier has recovered are released, at most the configured sweep limit per pass. A block that the
  // release decides against (retained, or over its releases) is dropped; one that could not be confirmed stays and is tried again.
  async sweep(): Promise<boolean> {
    const { config, jobs, logger } = this.host;
    // With the switch off the recorded blocks are left alone: no forge read, no write.
    if (!config.providerBlocks.release) return false;
    const now = this.host.now();
    const due = Object.entries(jobs.meta.provider_blocks ?? {})
      .filter(([, block]) => this.due(block, now))
      .slice(0, config.providerBlocks.sweepLimit);
    let changed = false;
    for (const [key, block] of due) {
      const outcome = await this.recovery.release(block);
      if (outcome === 'retry' || outcome === 'disabled' || outcome === 'unsupported') continue;
      logger.log?.('provider block ' + block.repository + '#' + block.number + ': ' + outcome);
      if (outcome === 'capped') await this.capHandOver(block);
      await this.drop(key, outcome === 'released' || outcome === 'already_released');
      changed = true;
    }
    return changed;
  }

  // Only a recovery that came after the block was added counts, and only once the tier has been quiet for quietMs since its last
  // provider failure. A block not due is kept as it is: an older recovery says nothing about this block.
  private due(block: ProviderBlockRecord, now: number): boolean {
    const { breaker, config } = this.host;
    const closedAt = breaker.recoveryClosedAt(block.tier);
    if (closedAt === null || closedAt <= block.addedAt) return false;
    const lastFailureAt = breaker.lastFailureAt(block.tier);
    return lastFailureAt === null || now - lastFailureAt >= config.providerBlocks.quietMs;
  }

  // The release cap is reached: the ticket goes to a human through the usual hand-over, and ForgeHands stops releasing it.
  private async capHandOver(block: ProviderBlockRecord): Promise<void> {
    const { jobs, logger, markForHuman } = this.host;
    const job = jobs.list().find((entry) => entry.id === block.job);
    if (!job) {
      logger.error('provider block: no job for the release cap of', block.repository + '#' + block.number);
      return;
    }
    const text =
      'ForgeHands: the provider outage blocked this ticket again after ' +
      (block.releases ?? 0) +
      ' automatic releases; a person decides how it continues.';
    await markForHuman(job.event, text, 'infrastructure');
  }

  // The durable receipt of a release: a release that was confirmed before the restart is not repeated.
  async releaseReceipt(key: string): Promise<'missing' | 'released' | 'unknown'> {
    const record = this.host.jobs.meta.provider_releases?.[key];
    if (!record) return 'missing';
    if (record.state === 'released') return 'released';
    // An intent whose label is still on the ticket: the removal never happened, so the release starts again.
    try {
      const { block } = record;
      const labels = await this.host.forge.labelsOf(block.repository, block.number, block.subject);
      if (labels.some((label) => label.name === block.label)) {
        await this.host.jobs.commitMeta('provider_releases', (draft) => without(draft, key), this.host.now());
        return 'missing';
      }
      // The label is gone after the intent: the removal happened, so only the queue handoff may be missing.
      await this.finish(block, key);
      return 'released';
    } catch {
      return 'unknown';
    }
  }

  // Reads everything the release decides on, from the forge and from the ledger. Null when a read fails: nothing is decided then.
  async observe(block: Readonly<OwnedProviderBlock>): Promise<ProviderRecoveryObservation | null> {
    const { config, forge, jobs, breaker } = this.host;
    try {
      const job = jobs.list().find((entry) => entry.id === block.job);
      let open: boolean;
      let head: string | null = null;
      if (block.subject === 'pull') {
        const pull: PullRequest = await forge.getPull(block.repository, block.number);
        open = pull.state === 'open';
        head = pull.head.sha;
      } else {
        open = (await forge.getIssue(block.repository, block.number)).state === 'open';
      }
      const events = await forge.labelEvents?.(block.repository, block.number, block.subject);
      if (!events) return null;
      const latest = events.at(-1) ?? null;
      const actor = (await forge.agentLogin?.()) ?? null;
      const snapshot = breaker.snapshot(block.tier);
      const closedAt = breaker.recoveryClosedAt(block.tier);
      const lastFailureAt = breaker.lastFailureAt(block.tier);
      const route = config.routes.get(block.route);
      // A job that ran on its fallback route failed on that route's tier, so the block belongs to that tier.
      const fellBack = job?.fell_back ? config.routes.get(job.fell_back) : undefined;
      const held = job ? (jobs.activeByKey(job.key)?.id ?? block.job) !== block.job : false;
      const subject = {
        repository: block.repository,
        number: block.number,
        subject: block.subject,
        head,
        job: block.job,
        route: block.route,
        open,
        held,
        routeEligible: route?.tier === block.tier || fellBack?.tier === block.tier,
        // The handover is still this job's only while the job is failed: a job a human re-queued no longer owns the block.
        providerHandoverJob: job?.status === 'failed' ? job.id : null,
      };
      const revision = createHash('sha256')
        .update(JSON.stringify([subject, latest, closedAt, lastFailureAt, snapshot.state, actor, job?.status ?? null]))
        .digest('hex');
      return {
        current: true,
        revision,
        recovery: { tier: block.tier, state: snapshot.state, closedAt, lastFailureAt },
        subject,
        authenticatedActor: actor,
        latest: latest
          ? { id: latest.id, actor: latest.actor ?? '', at: latest.at, label: latest.label, action: latest.action }
          : null,
      };
    } catch {
      return null;
    }
  }

  // The removal of the label, after the intent is durable and the observed revision still holds. The forge has no compare-and-delete, so
  // the revision is read again right before the write; a change between that read and the write is the residual risk recorded in the README.
  async commitOwnedRelease(input: {
    block: Readonly<OwnedProviderBlock>;
    revision: string;
    idempotencyKey: string;
  }): Promise<'released' | 'already_released' | 'precondition_changed' | 'handed_over' | 'unconfirmed'> {
    const { block, revision, idempotencyKey } = input;
    const { forge, jobs, logger } = this.host;
    const current = await this.observe(block);
    if (!current) return 'unconfirmed';
    if (current.revision !== revision) return 'precondition_changed';
    // The newest label event we observed: any change by someone else with a later id was made after this point.
    const watermark = current.latest?.id ?? block.addId;
    try {
      const target = (await forge.labelsOf(block.repository, block.number, block.subject)).find(
        (label) => label.name === block.label,
      );
      if (!target) return 'precondition_changed';
      const now = this.host.now();
      await jobs.commitMeta(
        'provider_releases',
        (draft) => ({ ...draft, [idempotencyKey]: { state: 'intent', at: now, block } }),
        now,
      );
      await forge.removeLabel(block.repository, block.number, target, block.subject);
    } catch (error) {
      logger.error('provider block: the label could not be removed:', (error as Error)?.message);
      return 'unconfirmed';
    }
    // The forge cannot compare and delete, so a human may have acted between the read and the removal. Checked after the removal.
    if (await this.humanChangedSince(block, watermark)) return this.handBack(block, idempotencyKey);
    await this.finish(block, idempotencyKey);
    return 'released';
  }

  // Whether anyone other than the authenticated ForgeHands account changed the label after the watermark. An unreadable history counts
  // as a change: the ticket then goes to a human rather than back to the queue.
  private async humanChangedSince(block: Readonly<OwnedProviderBlock>, watermark: number): Promise<boolean> {
    const { forge, logger } = this.host;
    try {
      const events = await forge.labelEvents?.(block.repository, block.number, block.subject);
      if (!events) return true;
      return events.some((event) => event.id > watermark && event.actor !== block.actor);
    } catch (error) {
      logger.error('provider block: the label history could not be read after the removal:', (error as Error)?.message);
      return true;
    }
  }

  // A human changed the ticket in the window. The blocked label is put back and the ticket is handed over, so the human's change is not
  // silently overridden; the release is not recorded, and the block is dropped by the caller.
  private async handBack(block: Readonly<OwnedProviderBlock>, idempotencyKey: string): Promise<'handed_over'> {
    const { jobs, handOverTarget, logger } = this.host;
    const job = jobs.list().find((entry) => entry.id === block.job);
    const target = job?.event
      ? targetOf(job.event)
      : { repository: block.repository, number: block.number, pullRequest: block.subject === 'pull' };
    const marked = await handOverTarget(
      target,
      'ForgeHands: a provider block was being released, but the label was changed by a person at the same time. The ticket is handed back to you.',
      { reason: 'blocked' },
    );
    if (!marked)
      logger.error('provider block: the hand-back of', block.repository + '#' + block.number, 'did not complete');
    const now = this.host.now();
    await jobs.commitMeta('provider_releases', (draft) => without(draft, idempotencyKey), now);
    return 'handed_over';
  }

  // The queue handoff: the recovered job waits again with its infrastructure budget reset, and the release is recorded in the same write.
  private async finish(block: ProviderBlockRecord, key: string): Promise<void> {
    const { jobs } = this.host;
    const now = this.host.now();
    const job = jobs.list().find((entry) => entry.id === block.job);
    if (job) {
      Object.assign(job, {
        status: 'queued',
        provider_releases: (job.provider_releases ?? 0) + 1,
        infra_retry: 0,
        infra_since: undefined,
        infra_kind: undefined,
        provider_retry_wait: undefined,
        next_try: undefined,
        retry_at: undefined,
        started: undefined,
        conversation_id: undefined,
        finished: undefined,
        result: undefined,
      });
    }
    await jobs.commitMeta(
      'provider_releases',
      (draft) => ({ ...draft, [key]: { state: 'released', at: now, block } }),
      now,
    );
  }

  // Removes a block once it is decided; a release keeps no receipt after its block is gone, since the label event cannot recur.
  private async drop(key: string, released: boolean): Promise<void> {
    const { jobs } = this.host;
    const now = this.host.now();
    await jobs.commitMeta('provider_blocks', (draft) => without(draft, key), now);
    if (released) {
      await jobs.commitMeta('provider_releases', (draft) => without(draft, key), now);
    }
  }
}
