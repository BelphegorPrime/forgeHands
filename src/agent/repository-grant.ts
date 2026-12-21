import type { RepositoryCredentialRole } from '../types.ts';

// A short-lived credential for one repository and one role, issued by a broker of one trusted forge instance. Nothing here is
// persisted: a grant lives for the one start that asked for it, so a restart never resumes with a cached credential.
export interface RepositoryGrantRequest {
  /** The trusted forge instance that hosts the repository. */
  instance: string;
  /** The canonical lowercase `owner/repo`. */
  repository: string;
  role: RepositoryCredentialRole;
}

export interface RepositoryGrant {
  /** Opaque and not secret: the only part of a grant that may reach diagnostics. */
  id: string;
  /** The secret itself. It goes only into the start payload. */
  credential: string;
  /** The scope the broker proves the credential covers. */
  scope: { repository: string; role: RepositoryCredentialRole };
  /** Expiry in epoch milliseconds, enforced by the forge and not by a ForgeHands timer. */
  expiresAt: number;
}

/** A broker is optional: an instance without one has no grant support, and a required grant is then refused. */
export interface RepositoryGrantBroker {
  issue(request: RepositoryGrantRequest): Promise<RepositoryGrant>;
  /** Present only when the forge can revoke a grant; expiry remains the guarantee when it cannot. */
  revoke?(grantId: string): Promise<void>;
}

export type RepositoryGrantBrokers = ReadonlyMap<string, RepositoryGrantBroker>;

export type GrantAcquisition = { ok: true; grant: RepositoryGrant } | { ok: false; reason: string };

// Why a grant the broker returned cannot be used, or undefined when it can. The reasons are fixed phrases: they never carry a value.
// The broker's answer is untrusted until it proves the request's scope and an expiry that is still in the future.
export function grantRefusal(grant: unknown, request: RepositoryGrantRequest, now: number): string | undefined {
  const candidate = grant as Partial<RepositoryGrant> | null | undefined;
  if (!candidate || typeof candidate.id !== 'string' || !candidate.id || typeof candidate.credential !== 'string')
    return 'the grant has no identifier or credential';
  if (candidate.scope?.repository !== request.repository || candidate.scope?.role !== request.role)
    return 'the grant scope does not match the request';
  if (typeof candidate.expiresAt !== 'number' || !Number.isFinite(candidate.expiresAt))
    return 'the grant has no provider-enforced expiry';
  if (candidate.expiresAt <= now) return 'the grant is expired';
  return undefined;
}

// Revokes a grant when the forge can, and never throws: a failed revocation is logged as a fixed phrase and expiry still bounds the grant.
export async function revokeRepositoryGrant(
  broker: RepositoryGrantBroker,
  grantId: string,
  log: (message: string) => void,
): Promise<void> {
  if (!broker.revoke) return;
  try {
    await broker.revoke(grantId);
  } catch {
    log('could not revoke a repository grant (' + grantId + '); it stays bounded by its expiry');
  }
}

// Asks the broker of the request's instance for a grant and refuses anything that is not provably in scope and unexpired. A refused
// grant that was issued is revoked before the refusal returns. No refusal falls back to another credential: the caller holds the start.
export async function acquireRepositoryGrant(input: {
  brokers: RepositoryGrantBrokers;
  request: RepositoryGrantRequest;
  now: () => number;
  log: (message: string) => void;
}): Promise<GrantAcquisition> {
  const { brokers, request, now, log } = input;
  const broker = brokers.get(request.instance);
  if (!broker) return { ok: false, reason: 'the credential broker is not supported for this forge instance' };
  let grant: RepositoryGrant;
  try {
    grant = await broker.issue(request);
  } catch {
    // The error text is not logged: a broker error can echo a request or a credential.
    return { ok: false, reason: 'the credential broker could not issue a grant' };
  }
  const refusal = grantRefusal(grant, request, now());
  if (refusal) {
    if (typeof grant?.id === 'string' && grant.id) await revokeRepositoryGrant(broker, grant.id, log);
    return { ok: false, reason: refusal };
  }
  return { ok: true, grant };
}
