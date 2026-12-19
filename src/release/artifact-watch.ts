import type { Forge } from '../types/forge.ts';
import type { Fetch, ReleaseRepoSettings } from '../types.ts';
import { type ArtifactResult, checkArtifact } from './artifact-check.ts';
import {
  type DeploymentOutcome,
  deploymentForgeOf,
  type ProvenArtifact,
  proposeDeploymentPin,
} from './deployment-proposal.ts';
import { observeRollout } from './operator-rollout.ts';
import { type TicketJournal, type TicketRecord } from './ticket-journal.ts';

/** How often the waiting releases are looked at. A pass reads the registry once per tag form; it is not a retry loop. */
const artifactWatchIntervalMs = 60_000;

// The immutable identity of a verified artifact, saved as evidence beside the deployment pull request.
function verifiedArtifactIdentity(result: Extract<ArtifactResult, { status: 'found' }>): string {
  return result.kind === 'container'
    ? result.image + '@' + result.digest
    : result.package + '@' + result.version + ' (' + result.integrity + ')';
}

export interface ArtifactWatchDeps {
  journal: TicketJournal;
  /** The instance the release tickets were written for (the journal key). */
  instance: string;
  /** The release settings of a repository (lower-case key), from the operator's configuration. */
  settingsOf: (repository: string) => ReleaseRepoSettings | undefined;
  /** The full forge of the instance: the deployment reads and writes go through it. */
  forge: Forge;
  /** The web address of the forge, for links in the deployment pull request. */
  forgeUrl?: string;
  /** Registry and package reads. */
  send: Fetch;
  /** DRY_RUN for a repository: nothing is read as a wait and nothing is written. */
  dry: (repository: string) => boolean;
  /** The one hand-over of the service (handOver): it comments, labels and mentions the human. Resolves to whether the comment is on. */
  handover: (repository: string, number: number, text: string, reason: string) => Promise<unknown>;
  logger: { error(...args: unknown[]): void; log?(...args: unknown[]): void };
  now?: () => number;
}

/**
 * The wait after a release's tag: a release recorded as awaiting its artifact is looked at on every pass until the artifact is found
 * (then its deployment is proposed), it is mismatched (blocked at once), or the deadline passes (a human is handed the release).
 * The state is the journal's, so a restart continues the same wait.
 */
export class ArtifactWatch {
  private readonly deps: ArtifactWatchDeps;
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<number> | null = null;

  constructor(deps: ArtifactWatchDeps) {
    this.deps = deps;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.run();
    }, artifactWatchIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One pass at a time; a call during a pass gets that pass. Never rejects: an error is logged and the pass goes on. */
  run(): Promise<number> {
    if (!this.running) {
      this.running = this.pass()
        .catch((error) => {
          this.deps.logger.error('artifact watch failed:', (error as Error).message);
          return 0;
        })
        .finally(() => {
          this.running = null;
        });
    }
    return this.running;
  }

  /** Advances every waiting release once; resolves to how many were looked at. */
  async pass(): Promise<number> {
    const waiting = await this.deps.journal.waiting(this.deps.instance);
    let looked = 0;
    for (const record of waiting) {
      if (this.deps.dry(record.repository)) continue;
      try {
        await this.advance(record);
        looked++;
      } catch (error) {
        this.deps.logger.error(
          'artifact watch of ' + record.repository + ' ' + record.tag + ' failed:',
          (error as Error).message,
        );
      }
    }
    await this.observeRollouts();
    return looked;
  }

  // The rollout of each deployment proposal is read after the waits. It only records what the GitOps bridge reports; a failure is
  // logged and the next pass reads it again, and nothing here dispatches or retries a deploy.
  private async observeRollouts(): Promise<void> {
    const { deps } = this;
    let proposals: TicketRecord[];
    try {
      proposals = await deps.journal.deploymentProposals(deps.instance);
    } catch (error) {
      deps.logger.error('rollout watch failed:', (error as Error).message);
      return;
    }
    for (const record of proposals) {
      const settings = deps.settingsOf(record.repository.toLowerCase());
      const destination = settings?.deployment?.repository.toLowerCase();
      if (!settings || !destination) continue;
      // A dry source or destination is never read as a rollout, and no record is written for it.
      if (deps.dry(record.repository) || deps.dry(destination)) continue;
      try {
        const observed = await observeRollout(deps.forge, record, settings);
        const current = record.deployment?.observation;
        if (!observed || (current?.state === observed.state && current.mergeSha === observed.mergeSha)) continue;
        // A terminal outcome is written after the merge itself is on record, so a restart never skips straight to a result.
        if (current === undefined && observed.state !== 'configuration_merged') {
          await this.journalObservation(record, { mergeSha: observed.mergeSha, state: 'configuration_merged' });
        }
        await this.journalObservation(record, observed);
      } catch (error) {
        deps.logger.error(
          'rollout watch of ' + record.repository + ' ' + record.tag + ' failed:',
          (error as Error).message,
        );
      }
    }
  }

  private async journalObservation(
    record: TicketRecord,
    observation: NonNullable<TicketRecord['deployment']>['observation'],
  ) {
    await this.journal(record, {
      state: record.state,
      deployment: { ...record.deployment!, observation },
    });
  }

  private async advance(record: TicketRecord): Promise<void> {
    const { deps } = this;
    const now = deps.now ?? Date.now;
    const settings = deps.settingsOf(record.repository.toLowerCase());
    const artifact = settings?.artifact;
    const version = record.version;
    if (!settings || !artifact || !version || record.pullRequest === undefined) {
      // The configuration has changed under the wait: the release is handed over, not guessed at.
      await this.finish(record, 'deployment_blocked', 'release_wait_unconfigured');
      return;
    }

    const result = await this.check(settings, version);
    if (result.status === 'mismatch') {
      await this.finish(record, 'artifact_mismatch', result.reason);
      return;
    }
    const expired = now() >= (record.deadline ?? 0);
    if (result.status === 'missing' || result.status === 'unavailable') {
      if (!expired) return;
      await this.finish(record, 'artifact_timeout', result.status === 'missing' ? 'artifact_missing' : result.reason);
      return;
    }

    if (!settings.deployment) {
      await this.journal(record, { state: 'artifact_verified' });
      deps.logger.log?.(record.repository + ' ' + record.tag + ': artifact found, no deployment is configured');
      return;
    }
    const outcome = await this.propose(record, settings, result, version);
    if (outcome.status === 'already_pinned') {
      await this.journal(record, { state: 'artifact_verified', reason: 'already_pinned' });
      return;
    }
    if (outcome.status === 'retry') {
      if (expired) await this.finish(record, 'deployment_blocked', outcome.reason);
      return;
    }
    if (outcome.status === 'blocked') {
      await this.finish(record, 'deployment_blocked', outcome.reason);
      return;
    }
    await this.journal(record, {
      state: 'deployment_proposed',
      deployment: {
        repository: outcome.repository,
        pullRequest: outcome.pullRequest,
        artifactIdentity: verifiedArtifactIdentity(result),
      },
    });
    // The link is a plain comment: the human is not mentioned for a proposal that needs no decision yet.
    const link = deps.forgeUrl
      ? deps.forgeUrl.replace(/\/+$/, '') + '/' + outcome.repository + '/pulls/' + outcome.pullRequest
      : '#' + outcome.pullRequest + ' in ' + outcome.repository;
    await deps.forge
      .addComment(
        record.repository,
        record.pullRequest!,
        'Deployment proposed for ' +
          record.tag +
          ': ' +
          link +
          '. ForgeHands does not merge it; a human reviews and merges it.',
      )
      .catch((error) => deps.logger.error('deployment link comment failed:', (error as Error).message));
  }

  private async check(settings: ReleaseRepoSettings, version: string): Promise<ArtifactResult> {
    try {
      return await checkArtifact(settings.artifact!, settings.tagPattern, version, this.deps.send);
    } catch {
      return { status: 'unavailable', reason: 'artifact_check_failed' };
    }
  }

  private async propose(
    record: TicketRecord,
    settings: ReleaseRepoSettings,
    result: Extract<ArtifactResult, { status: 'found' }>,
    version: string,
  ): Promise<DeploymentOutcome> {
    const forge = deploymentForgeOf(this.deps.forge);
    if (!forge) return { status: 'blocked', reason: 'forge_cannot_propose' };
    const artifact: ProvenArtifact =
      result.kind === 'container'
        ? { kind: 'container', image: result.image, digest: result.digest }
        : { kind: 'npm', package: result.package, version: result.version, integrity: result.integrity };
    return proposeDeploymentPin(
      {
        repository: record.repository,
        pullRequest: record.pullRequest!,
        version,
        tag: record.tag,
        commitSha: record.commitSha,
        changelogPath: settings.changelogPath,
        settings,
        artifact,
        forgeUrl: this.deps.forgeUrl,
      },
      forge,
    );
  }

  // A terminal state: the journal is written first, then the release pull request is handed to the human (comment, label, mention).
  private async finish(
    record: TicketRecord,
    state: 'artifact_mismatch' | 'artifact_timeout' | 'deployment_blocked',
    reason: string,
  ) {
    await this.journal(record, { state, reason });
    // A record without its pull request has no place to hand over to; the journal still says what happened.
    if (record.pullRequest === undefined) return;
    const text =
      state === 'artifact_timeout'
        ? 'The artifact of ' +
          record.tag +
          ' did not appear in time (' +
          reason +
          '). No deployment is proposed; the release needs a look.'
        : state === 'artifact_mismatch'
          ? 'The artifact of ' + record.tag + ' does not match the release (' + reason + '). No deployment is proposed.'
          : 'The deployment of ' +
            record.tag +
            ' was not proposed (' +
            reason +
            '). The release is not changed; a human decides.';
    await this.deps.handover(record.repository, record.pullRequest, text, state);
  }

  private async journal(record: TicketRecord, patch: Partial<TicketRecord> & { state: TicketRecord['state'] }) {
    const { updatedAt: _, ...rest } = record;
    await this.deps.journal.write(this.deps.instance, { ...rest, ...patch });
    Object.assign(record, patch);
  }
}
