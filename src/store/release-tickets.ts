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

export type DeploymentObservationState = 'configuration_merged' | 'deployment_succeeded' | 'deployment_failed';

export interface DeploymentRecord {
  repository: string;
  pullRequest: number;
  /** Immutable identity of the verified artifact, e.g. `image@digest` or `package@version (integrity)`. */
  artifactIdentity?: string;
  /** Observed deployment outcome, when one was recorded for the deployment change. */
  observation?: { mergeSha: string; state: DeploymentObservationState };
}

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
  /** The deployment pull request, once it is opened or found, with the verified artifact identity when known. */
  deployment?: DeploymentRecord;
}

const states: ReadonlySet<string> = new Set<string>(['tagged', ...releasedStates]);
const observationStates: ReadonlySet<string> = new Set<string>([
  'configuration_merged',
  'deployment_succeeded',
  'deployment_failed',
]);

function isDeploymentRecord(value: unknown): value is DeploymentRecord {
  if (typeof value !== 'object' || value === null) return false;
  const deployment = value as Record<string, unknown>;
  if (typeof deployment.repository !== 'string' || !Number.isSafeInteger(deployment.pullRequest)) return false;
  if (deployment.artifactIdentity !== undefined && typeof deployment.artifactIdentity !== 'string') return false;
  if (deployment.observation !== undefined) {
    if (typeof deployment.observation !== 'object' || deployment.observation === null) return false;
    const observation = deployment.observation as Record<string, unknown>;
    if (typeof observation.mergeSha !== 'string' || !observationStates.has(observation.state as string)) return false;
  }
  return true;
}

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
    (row.deployment === undefined || isDeploymentRecord(row.deployment))
  );
}
