import type { Config } from '../types.ts';

// The exact secret allowlist a managed Epic reviewer run gets: its deploy key, the forge URL and the Git config
// file. It is built from those three sources only, so no forge token, metadata token or agent secret can leak in.
export function managedReviewerSecrets(
  config: Config,
  repository: string,
  gitConfigGlobal: string,
): Record<string, string> | null {
  // Managed Epics and their reviewers only exist on the direct-mode config; a webhook config manages no repository.
  if (config.mode !== 'direct') return null;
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
