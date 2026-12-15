import type { JobLedger } from '../store/jobs.ts';
import type { ControlAction, ControlScope, Logger } from '../types.ts';
import { applyControl } from './control.ts';
import {
  type LimitOverrides,
  type LimitRecord,
  persistRuntimeLimits,
  type RuntimeLimitValues,
  writeLimitRecord,
} from './control-limits.ts';

/** What the control changes need from the dispatcher, read at call time (see ./push-review.ts). */
export interface ControlChangesHost {
  readonly jobs: JobLedger;
  readonly logger: Logger;
  readonly now: () => number;
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
  tick(): Promise<void>;
}

/**
 * The operator's pause, drain and resume, and the limit overrides. Each write runs in the exclusive section, so it never overtakes a start
 * in progress; a resume or a limit change asks for a pass straight after the write, and the write does not wait for that pass.
 */
export class ControlChanges {
  private readonly host: ControlChangesHost;

  constructor(host: ControlChangesHost) {
    this.host = host;
  }

  async changeControl(action: ControlAction, scope: ControlScope, reason: string): Promise<void> {
    await this.host.exclusive(() => applyControl(this.host.jobs, action, scope, reason, this.host.now()));
    // Acknowledge the durable write without waiting for upstream work in the next pass.
    if (action === 'resume')
      this.host.tick().catch((error) => this.host.logger.error('dispatch failed:', error.message));
  }

  async changeRuntimeLimits(override: { values: RuntimeLimitValues; minutes: number } | null, reason: string) {
    await this.host.exclusive(async () => {
      const at = this.host.now();
      const entry = override
        ? {
            action: 'set' as const,
            at,
            actor: 'CONTROL_TOKEN' as const,
            reason,
            expires_at: at + override.minutes * 60000,
            values: override.values,
          }
        : { action: 'clear' as const, at, actor: 'CONTROL_TOKEN' as const, reason };
      await persistRuntimeLimits(this.host.jobs, entry);
      this.host.logger.log?.('Control limits changed', entry);
    });
    this.host.tick().catch((error) => this.host.logger.error('dispatch failed:', error.message));
  }

  // Set or clear the limit override. The HTTP caller validates the values; a null override clears and ignores the TTL.
  async changeLimits(overrides: LimitOverrides | null, expiresInMinutes: number, reason: string): Promise<void> {
    await this.host.exclusive(async () => {
      const at = this.host.now();
      const entry: LimitRecord = overrides
        ? {
            action: 'set',
            overrides,
            expiresAt: at + expiresInMinutes * 60000,
            changedAt: at,
            actor: 'CONTROL_TOKEN',
            reason,
          }
        : { action: 'clear', changedAt: at, actor: 'CONTROL_TOKEN', reason };
      await writeLimitRecord(this.host.jobs, entry, at);
      this.host.logger.log?.('Control limits changed', entry);
    });
    this.host.tick().catch((error) => this.host.logger.error('dispatch failed:', error.message));
  }
}
