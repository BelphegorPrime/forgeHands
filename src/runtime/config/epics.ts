import { decodeJsonConfigObject } from '../../config-decoders.ts';
import { UUID, wholeOf } from './primitives.ts';

// EPIC_GAP_MAX_TICKETS: a whole number from 1 to 20 (wholeOf takes 0, so that is refused here).
export function epicGapMaxTicketsOf(value: string | undefined): number {
  const number = wholeOf(value, 3, 'EPIC_GAP_MAX_TICKETS', 20);
  if (number < 1) throw new Error('EPIC_GAP_MAX_TICKETS must be a whole number from 1 to 20');
  return number;
}

export function parseEpicCloseHoldRepos(value: string | undefined, allowed: Set<string>, forge: string): Set<string> {
  const repos = new Set(
    (value || '')
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
  if (repos.size && forge === 'gitlab')
    throw new Error('EPIC_CLOSE_HOLD_REPOS is supported only with FORGE=forgejo or FORGE=gitea');
  for (const repo of repos) {
    if (!allowed.has(repo)) throw new Error('EPIC_CLOSE_HOLD_REPOS entry ' + repo + ' is not in ALLOWED_REPOS');
  }
  return repos;
}

export function parseEpicManagedRepos(value: string | undefined, allowed: Set<string>, forge: string): Set<string> {
  const repos = new Set(
    (value || '')
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
  if (repos.size && forge === 'gitlab')
    throw new Error('EPIC_MANAGED_REPOS is supported only with FORGE=forgejo or FORGE=gitea');
  for (const repo of repos) {
    if (!allowed.has(repo)) throw new Error('EPIC_MANAGED_REPOS entry ' + repo + ' is not in ALLOWED_REPOS');
  }
  return repos;
}

// EPIC_REVIEWERS: {"owner/repo": {"profile": "<agent profile uuid>", "key_secret": "<ENV NAME>", "key_id": 1, "fingerprint": "SHA256:<base64>"}, ...}
// The deploy-key value is read from the environment by name and never echoed: errors name the variable only.
export function parseEpicReviewers(
  env: Record<string, string | undefined>,
  epicManagedRepos: Set<string>,
  forge: string,
  forgeToken: string | undefined,
  agentSecretNames: string[],
  secretEnv: NodeJS.ProcessEnv,
): {
  reviewers: Map<string, { profile: string; keySecret: string; keyId: number; fingerprint: string }>;
  metadataToken: string | null;
} {
  const reviewers = new Map<string, { profile: string; keySecret: string; keyId: number; fingerprint: string }>();
  const raw = (env.EPIC_REVIEWERS || '').trim();
  if (!raw) return { reviewers, metadataToken: null };
  if (forge === 'gitlab') throw new Error('EPIC_REVIEWERS is supported only with FORGE=forgejo or FORGE=gitea');
  const decoded = decodeJsonConfigObject(raw);
  if (!decoded.ok) throw new Error('EPIC_REVIEWERS must be a JSON object');
  const secretNames = new Set(agentSecretNames);
  for (const [rawRepo, entry] of Object.entries(decoded.value)) {
    const repo = rawRepo.trim().toLowerCase();
    if (!epicManagedRepos.has(repo)) throw new Error('EPIC_REVIEWERS entry ' + repo + ' is not in EPIC_MANAGED_REPOS');
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new Error('EPIC_REVIEWERS entry ' + repo + ' needs a "profile" agent profile UUID');
    const value = entry as Record<string, unknown>;
    if (!UUID.test(String(value.profile || '')))
      throw new Error('EPIC_REVIEWERS entry ' + repo + ' needs a "profile" agent profile UUID');
    const keySecret = typeof value.key_secret === 'string' ? value.key_secret : '';
    let secretProblem: string | null = null;
    if (!/^[A-Z][A-Z0-9_]*$/.test(keySecret)) secretProblem = 'it is not an environment variable name';
    else if (!secretEnv[keySecret]) secretProblem = keySecret + ' is not set';
    else if (secretNames.has(keySecret)) secretProblem = keySecret + ' is in AGENT_SECRETS';
    else if (secretEnv[keySecret] === forgeToken) secretProblem = keySecret + ' holds the forge token';
    if (secretProblem !== null)
      throw new Error('EPIC_REVIEWERS entry ' + repo + ' has an invalid "key_secret": ' + secretProblem);
    const keyId = value.key_id;
    if (typeof keyId !== 'number' || !Number.isSafeInteger(keyId) || keyId <= 0)
      throw new Error('EPIC_REVIEWERS entry ' + repo + ' needs a positive integer "key_id"');
    const fingerprint = value.fingerprint;
    if (typeof fingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}=?$/.test(fingerprint))
      throw new Error('EPIC_REVIEWERS entry ' + repo + ' needs a "fingerprint" like SHA256:<base64>');
    reviewers.set(repo, { profile: String(value.profile), keySecret, keyId, fingerprint });
  }
  const metadataToken = (env.EPIC_REVIEWER_METADATA_TOKEN || '').trim();
  if (!metadataToken) throw new Error('EPIC_REVIEWER_METADATA_TOKEN is required with EPIC_REVIEWERS');
  if (forgeToken !== undefined && metadataToken === forgeToken)
    throw new Error('EPIC_REVIEWER_METADATA_TOKEN must differ from FORGE_TOKEN');
  for (const { keySecret } of reviewers.values()) {
    if (metadataToken === secretEnv[keySecret])
      throw new Error('EPIC_REVIEWER_METADATA_TOKEN must differ from ' + keySecret);
  }
  return { reviewers, metadataToken };
}
