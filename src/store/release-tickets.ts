/**
 * The state of one ticket release, kept until a restart: "tagged" once the tag exists, "released" once the release is read back.
 * With an artifact check the release waits in "awaiting_artifact" and ends in one of the artifact or deployment states below.
 * It is a fact of the job ledger (meta.release_tickets), so a restart continues from it.
 */
export type TicketState =
  | 'tagged'
  | 'released'
  | 'awaiting_artifact'
  | 'artifact_verified'
  | 'artifact_timeout'
  | 'artifact_mismatch'
  | 'deployment_proposed'
  | 'deployment_blocked';

/** States of a release whose tag and release are on the forge: a replayed delivery changes nothing in any of them. */
export const releasedStates: ReadonlySet<TicketState> = new Set<TicketState>([
  'released',
  'awaiting_artifact',
  'artifact_verified',
  'artifact_timeout',
  'artifact_mismatch',
  'deployment_proposed',
  'deployment_blocked',
]);

export interface TicketRecord {
  state: TicketState;
  repository: string;
  tag: string;
  commitSha: string;
  updatedAt: number;
  /** The version of the release (no leading v), kept with the wait so that a restart needs no other read. */
  version?: string;
  /** The release pull request the feedback and the deployment link go to. */
  pullRequest?: number;
  /** Epoch milliseconds after which a missing artifact is a timeout (awaiting_artifact only). */
  deadline?: number;
  /** Why the state was reached, one fixed word (artifact_timeout, deployment_blocked, ...). Never forge text. */
  reason?: string;
  /** The deployment pull request, once it is opened or found. */
  deployment?: { repository: string; pullRequest: number };
}

const states: ReadonlySet<string> = new Set<string>(['tagged', ...releasedStates]);

/** A ledger entry is read only when it has this shape; a malformed entry is dropped on load, so it cannot block the other releases. */
export function isTicketRecord(value: unknown): value is TicketRecord {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    states.has(row.state as string) &&
    typeof row.repository === 'string' &&
    typeof row.tag === 'string' &&
    typeof row.commitSha === 'string' &&
    Number.isSafeInteger(row.updatedAt) &&
    (row.version === undefined || typeof row.version === 'string') &&
    (row.pullRequest === undefined || Number.isSafeInteger(row.pullRequest)) &&
    (row.deadline === undefined || Number.isSafeInteger(row.deadline)) &&
    (row.reason === undefined || typeof row.reason === 'string') &&
    (row.deployment === undefined ||
      (typeof row.deployment === 'object' &&
        row.deployment !== null &&
        typeof (row.deployment as Record<string, unknown>).repository === 'string' &&
        Number.isSafeInteger((row.deployment as Record<string, unknown>).pullRequest)))
  );
}
