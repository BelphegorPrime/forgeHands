import type { Config, RepositoryCredential, RepositoryCredentialRole } from '../types.ts';
import type { RepositoryGrant } from './repository-grant.ts';

// The exact secret allowlist a managed Epic reviewer run gets: its deploy key, the forge URL and the Git config
// file. It is built from those three sources only, so no forge token, metadata token or agent secret can leak in.
export function managedReviewerSecrets(
  config: Config,
  repository: string,
  gitConfigGlobal: string,
): Record<string, string> | null {
  const entry = config.epicReviewers.get(repository.trim().toLowerCase());
  if (!entry) return null;
  const keyValue = process.env[entry.keySecret];
  if (!keyValue || !keyValue.trim()) return null;
  const secrets: Record<string, string> = {
    EPIC_REVIEWER_SSH_KEY: keyValue,
    GIT_CONFIG_GLOBAL: gitConfigGlobal,
  };
  if (config.forgeAccess) secrets.FORGEJO_URL = config.forgeAccess.url;
  return secrets;
}

/** Why an enrolled start is held: a fixed phrase, never a role name, a binding or a value. */
export type EnrolledStartHold = { ok: false; reason: string };
export type EnrolledStart = { ok: true; secrets: Record<string, string> } | EnrolledStartHold;

// A bound forge URL does not say which forge instance hosts the repository, so a credential sent to that URL could reach the wrong
// server. Until the repository is routed to its instance (epic #1412) an enrolled start is held before any grant or request.
export function enrolledRoutingHold(instanceRouted: boolean): EnrolledStartHold | undefined {
  if (instanceRouted) return undefined;
  return { ok: false, reason: 'instance routing for enrolled repositories is not available yet' };
}

// The role a run plays, from the trusted route kind and the planner and managed flags. An ordinary execution and a fix round of a
// pull request, a CI-failure round and a conflict round are workers, a CI-green review is a reviewer and a managed Epic review is a
// managedReviewer. A planner run is never a worker, and every other kind (release and so on) has no role yet, so an enrolled repository holds it.
// The reader role is the clone identity; no run takes it yet, so it never enters a payload.
export function credentialRoleOf(input: {
  kind: string;
  planner: boolean;
  managed: boolean;
}): RepositoryCredentialRole | undefined {
  if (input.managed) return input.kind === 'epic_done' ? 'managedReviewer' : undefined;
  switch (input.kind) {
    case 'issue':
    case 'pull_request':
    case 'ci_failure':
    case 'conflict':
      return input.planner ? undefined : 'worker';
    case 'ci_success':
      return 'reviewer';
    default:
      return undefined;
  }
}

// Builds the complete payload of an enrolled repository's start: its dedicated role credential, the bound forge URL and the per-start
// Git config file, and nothing else. Every other secret (forge, control, OpenHands, publisher, merge and provider keys) stays ForgeHands-side.
// A start whose role is missing, changes role on fallback, needs a credential broker grant it does not have or has no bound forge URL is
// held before any POST. A broker-required role takes the grant's secret, and only when the caller already holds a grant for it.
export function enrolledStartSecrets(input: {
  entry: Readonly<Partial<Record<RepositoryCredentialRole, RepositoryCredential>>>;
  role: RepositoryCredentialRole | undefined;
  effectiveRole: RepositoryCredentialRole | undefined;
  forgeUrl: string | undefined;
  tokenName: string;
  gitConfigGlobal: string;
  /** The grant a broker issued for this start, when the role is broker-required and a broker of its instance exists. */
  grant?: RepositoryGrant;
}): EnrolledStart {
  const { entry, role, effectiveRole, forgeUrl, tokenName, gitConfigGlobal, grant } = input;
  if (role === undefined) return { ok: false, reason: 'this kind of run has no credential role' };
  if (effectiveRole !== role) return { ok: false, reason: 'the fallback route has another credential role' };
  // The managed reviewer's identity is the verified deploy key; no binding is matched to it yet, so an enrolled managed review waits.
  if (role === 'managedReviewer') return { ok: false, reason: 'managed review has no identity match yet' };
  const credential = entry[role];
  if (!credential) return { ok: false, reason: 'the role has no credential' };
  // A broker-required role has no static value: without a grant from a broker of this instance the start is held, as before.
  let value: string;
  if (credential.mode === 'static') value = credential.value;
  else if (grant) value = grant.credential;
  else return { ok: false, reason: 'the credential broker is not supported yet' };
  if (!forgeUrl) return { ok: false, reason: 'no forge URL is bound to this start' };
  return {
    ok: true,
    secrets: { [tokenName]: value, FORGEJO_URL: forgeUrl, GIT_CONFIG_GLOBAL: gitConfigGlobal },
  };
}
