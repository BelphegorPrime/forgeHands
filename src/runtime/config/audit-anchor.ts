import { REPO } from './primitives.ts';

export interface AuditAnchorTarget {
  repository: string;
  branch: string;
  token: string;
}

const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;

interface Surroundings {
  forge: string;
  /** FORGE_URL and FORGE_TOKEN are both set. */
  connected: boolean;
  allowedRepos: ReadonlySet<string>;
  /** Every other credential of the process, and every value the agents receive. */
  otherSecrets: readonly (string | null | undefined)[];
}

/**
 * AUDIT_ANCHOR_REPO, AUDIT_ANCHOR_BRANCH and AUDIT_ANCHOR_TOKEN: where the newest audit link is kept outside the ledger. Null when unset.
 * The repository and its token stay out of the agents' reach, because an anchor an agent could write would prove nothing.
 */
export function parseAuditAnchor(env: NodeJS.ProcessEnv, around: Surroundings): AuditAnchorTarget | null {
  const repository = (env.AUDIT_ANCHOR_REPO || '').trim().toLowerCase();
  const token = env.AUDIT_ANCHOR_TOKEN || '';
  if (!repository && !token) {
    if (env.AUDIT_ANCHOR_BRANCH) throw new Error('AUDIT_ANCHOR_BRANCH needs AUDIT_ANCHOR_REPO and AUDIT_ANCHOR_TOKEN');
    return null;
  }
  if (!repository || !token) throw new Error('AUDIT_ANCHOR_REPO and AUDIT_ANCHOR_TOKEN must be set together');
  if ((around.forge !== 'forgejo' && around.forge !== 'gitea') || !around.connected)
    throw new Error('AUDIT_ANCHOR_REPO needs FORGE=forgejo or gitea, FORGE_URL and FORGE_TOKEN');
  if (!REPO.test(repository) || repository.split('/').length !== 2)
    throw new Error('AUDIT_ANCHOR_REPO must be one owner/repository');
  if (around.allowedRepos.has(repository))
    throw new Error('AUDIT_ANCHOR_REPO must not be in ALLOWED_REPOS: the agents can write there');
  const branch = env.AUDIT_ANCHOR_BRANCH || 'main';
  if (branch.length > 200 || !BRANCH.test(branch) || branch.includes('..'))
    throw new Error('AUDIT_ANCHOR_BRANCH must be a branch name');
  if (!/^[\x21-\x7e]{16,512}$/.test(token))
    throw new Error('AUDIT_ANCHOR_TOKEN must be 16 to 512 characters without whitespace');
  if (around.otherSecrets.includes(token))
    throw new Error('AUDIT_ANCHOR_TOKEN must belong to an account of its own and differ from every other secret');
  return { repository, branch, token };
}
