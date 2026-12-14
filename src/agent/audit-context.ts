import { createHash } from 'node:crypto';
import type { AuditInput } from '../store/audit.ts';

/** `owner/repo#42`: the stable correlation id every audit event of a ticket shares. */
export function ticketAuditCorrelation(repository: string, issue: number): string {
  return `${repository.toLowerCase()}#${issue}`;
}

/** `owner/repo#pr12`: the stable correlation id every audit event of a pull request shares. */
export function prAuditCorrelation(repository: string, pullRequest: number): string {
  return `${repository.toLowerCase()}#pr${pullRequest}`;
}

/**
 * A digest over the policy kind and the allowlisted values only, with keys sorted so an object built in a different
 * insertion order hashes the same. Arrays keep their given order, and a value that was never passed in cannot leak.
 */
export function auditPolicyDigest(
  kind: string,
  allowedPolicy: Record<string, string | number | boolean | readonly string[]>,
): string {
  const entries = Object.keys(allowedPolicy)
    .sort()
    .map((key) => [key, allowedPolicy[key]]);
  return createHash('sha256')
    .update(JSON.stringify([kind, entries]), 'utf8')
    .digest('hex');
}

/**
 * Record an audit event without letting the audit path change a run start, retry or admission: a throw or a null
 * result becomes `false`, the input is never logged, and a broken logger cannot turn the swallowed failure into a throw.
 */
export function safeAudit(
  jobs: { recordAudit(input: AuditInput): unknown },
  input: AuditInput,
  logger?: { error(...a: unknown[]): void },
): boolean {
  try {
    const event = jobs.recordAudit(input);
    return event !== null && event !== undefined;
  } catch {
    try {
      logger?.error('audit record failed');
    } catch {
      // Logging is best effort; it must not make the audit path throw.
    }
    return false;
  }
}
