// The external anchor of the audit chain (AUDIT_ANCHOR_REPO, #1621): once an hour the newest link goes to a repository of its own, where a
// later rewrite of the whole ledger cannot reach it. Only the link leaves ForgeHands, never an event.
import { isDry } from '../dry.ts';
import { decodeBase64 } from '../forge/knowledge.ts';
import {
  type AuditCheckpoint,
  checkpointPath,
  checkpointText,
  newestCheckpoint,
  parseCheckpoint,
} from '../store/audit-checkpoint.ts';
import type { JobLedger } from '../store/jobs.ts';
import type { Forge } from '../types/forge.ts';
import type { DirectConfig, Logger } from '../types.ts';

const TICK_MS = 60_000;
const ANCHOR_MS = 60 * 60_000;
// A failed write is repeated after this time: until it lands, the newest records have no proof outside the ledger.
const RETRY_MS = 5 * 60_000;

export interface AuditAnchorHost {
  readonly config: DirectConfig;
  readonly jobs: JobLedger;
  readonly logger: Logger;
  readonly now: () => number;
}

const message = (error: unknown): string => String((error as Error)?.message ?? error).slice(0, 200);

export class AuditAnchor {
  private readonly host: AuditAnchorHost;
  private readonly forge: Forge | null;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | null = null;
  private nextAt = -Infinity;
  private anchored: AuditCheckpoint | null = null;

  /** `forge` acts with the anchor's own token; null when the anchor is off. */
  constructor(host: AuditAnchorHost, forge: Forge | null) {
    this.host = host;
    this.forge = forge;
  }

  start(): void {
    if (!this.forge || !this.host.config.auditAnchor || this.timer) return;
    this.timer = setInterval(() => void this.run(), TICK_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Writes the newest link when the hour is over and the link changed. Never rejects and never holds up other work. */
  run(): Promise<void> {
    this.running ??= this.pass().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async pass(): Promise<void> {
    const { config, jobs, logger, now } = this.host;
    const target = config.auditAnchor;
    if (!this.forge || !target || isDry(config, target.repository) || now() < this.nextAt) return;
    this.nextAt = now() + ANCHOR_MS;
    try {
      const newest = newestCheckpoint(jobs.auditSnapshot());
      if (!newest) return;
      if (newest.sequence === this.anchored?.sequence && newest.chainHash === this.anchored.chainHash) return;
      if (await this.write(this.forge, target, newest)) this.anchored = newest;
    } catch (error) {
      this.nextAt = now() + RETRY_MS;
      logger.error('could not anchor the audit chain in ' + target.repository + ':', message(error));
    }
  }

  // The file is read first: after a restart, or a write whose answer was lost, it is there already. An existing file is never replaced.
  private async write(
    forge: Forge,
    { repository, branch }: { repository: string; branch: string },
    checkpoint: AuditCheckpoint,
  ): Promise<boolean> {
    const path = checkpointPath(checkpoint.sequence);
    const existing = await forge.readFile!(repository, path, branch);
    if (existing) {
      const bytes = decodeBase64(existing.content);
      const held = bytes && parseCheckpoint(path, Buffer.from(bytes).toString('utf8'));
      if (held?.chainHash === checkpoint.chainHash) return true;
      // Either the ledger was replaced (a restored backup, a rewrite) or the anchor was changed. Only a human can tell which.
      this.host.logger.error(
        'AUDIT ANCHOR MISMATCH: ' +
          path +
          ' in ' +
          repository +
          ' holds another link than the ledger for record ' +
          checkpoint.sequence,
      );
      return false;
    }
    await forge.writeFile!(repository, path, {
      message: 'audit: anchor record ' + checkpoint.sequence,
      branch,
      content: Buffer.from(checkpointText(checkpoint)).toString('base64'),
    });
    return true;
  }
}
