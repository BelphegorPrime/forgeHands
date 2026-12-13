import type { BreakerState } from '../types.ts';

export interface OwnedProviderBlock {
  repository: string;
  number: number;
  subject: 'issue' | 'pull';
  job: string;
  tier: string;
  route: string;
  /** Exact head of a blocked pull request. Issue recovery has no pull request head. */
  head: string | null;
  label: string;
  /** Authenticated Forge account and exact, persisted label-add receipt. */
  actor: string;
  addId: number;
  addedAt: number;
}

export interface ProviderRecoveryObservation {
  /** Complete, fresh evidence for the exact subject. An incomplete read must return null. */
  current: boolean;
  recovery: { tier: string; state: BreakerState; closedAt: number | null };
  subject: Pick<OwnedProviderBlock, 'repository' | 'number' | 'subject' | 'head' | 'job' | 'route'> & {
    open: boolean;
    held: boolean;
    routeEligible: boolean;
    /** Identity of the current provider handover, not the last run of any kind. */
    providerHandoverJob: string | null;
  };
  authenticatedActor: string | null;
  latest: { id: number; actor: string; at: number; label: string; action: 'add' | 'remove' } | null;
  /** Opaque compare token for the exact observed subject, handover, label and release eligibility. */
  revision: string | null;
}

type Outcome = 'disabled' | 'unsupported' | 'retained' | 'retry' | 'released' | 'already_released';

export interface ProviderRecoveryPort {
  /** Reads the durable receipt for the exact idempotency key before inspecting the current label. */
  releaseReceipt?(idempotencyKey: string): Promise<'missing' | 'released' | 'unknown'>;
  observe(block: Readonly<OwnedProviderBlock>): Promise<ProviderRecoveryObservation | null>;
  /**
   * Must compare the reviewed revision at the destination, not implement GET then unconditional DELETE.
   * It must use the existing queue admission rules, reset only the recovered job's budget, and
   * reconcile a prior commit of the same key even after a lost response/restart. The label release
   * and the once-only queue handoff must be durably associated before reporting success.
   * Adapters without these guarantees must omit the capability rather than best-effort a write.
   */
  commitOwnedRelease?(input: {
    block: Readonly<OwnedProviderBlock>;
    revision: string;
    idempotencyKey: string;
  }): Promise<'released' | 'already_released' | 'precondition_changed' | 'unconfirmed'>;
}

function validBlock(block: Readonly<OwnedProviderBlock>): boolean {
  const values = [block.repository, block.job, block.tier, block.route, block.label, block.actor];
  return (
    values.every((value) => typeof value === 'string' && value.trim().length > 0) &&
    Number.isSafeInteger(block.number) &&
    block.number > 0 &&
    Number.isSafeInteger(block.addId) &&
    block.addId > 0 &&
    Number.isSafeInteger(block.addedAt) &&
    block.addedAt > 0 &&
    ((block.subject === 'issue' && block.head === null) ||
      (block.subject === 'pull' && typeof block.head === 'string' && /^[a-f0-9]{40,64}$/.test(block.head)))
  );
}

/** Owns the fail-closed release decision; never falls back to the forge's ordinary label DELETE. */
export class ProviderRecovery {
  private readonly options: {
    enabled?: boolean;
    isDry: (repository: string) => boolean;
    now: () => number;
    port: ProviderRecoveryPort;
  };

  constructor(options: ProviderRecovery['options']) {
    this.options = options;
  }

  async release(input: Readonly<OwnedProviderBlock>): Promise<Outcome> {
    const { enabled, isDry, now, port } = this.options;
    if (enabled !== true || isDry(input.repository)) return 'disabled';
    if (!port.commitOwnedRelease || !port.releaseReceipt) return 'unsupported';
    const block = Object.freeze({ ...input });
    if (!validBlock(block)) return 'retained';
    const idempotencyKey = JSON.stringify([block.repository, block.subject, block.number, block.label, block.addId]);
    try {
      const receipt = await port.releaseReceipt(idempotencyKey);
      if (receipt === 'released') return 'already_released';
      if (receipt !== 'missing') return 'retry';
      const o = await port.observe(block);
      if (!o?.current) return 'retry';
      const { subject, recovery, latest, revision } = o;
      if (
        recovery.tier !== block.tier ||
        recovery.state !== 'closed' ||
        recovery.closedAt === null ||
        !Number.isSafeInteger(recovery.closedAt) ||
        recovery.closedAt <= block.addedAt ||
        recovery.closedAt > now() ||
        subject.repository !== block.repository ||
        subject.number !== block.number ||
        subject.subject !== block.subject ||
        subject.head !== block.head ||
        subject.job !== block.job ||
        subject.route !== block.route ||
        subject.providerHandoverJob !== block.job ||
        !subject.open ||
        subject.held ||
        !subject.routeEligible ||
        o.authenticatedActor !== block.actor ||
        latest?.id !== block.addId ||
        latest.action !== 'add' ||
        latest.actor !== block.actor ||
        latest.at !== block.addedAt ||
        latest.label !== block.label ||
        !revision
      )
        return 'retained';

      const result = await port.commitOwnedRelease({ block, revision, idempotencyKey });
      if (result === 'released' || result === 'already_released') return result;
      return result === 'precondition_changed' ? 'retained' : 'retry';
    } catch {
      return 'retry';
    }
  }
}
