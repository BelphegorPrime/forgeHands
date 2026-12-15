import { createForgeWithAccess } from '../forge/index.ts';
import type { Forge } from '../types/forge.ts';
import type { Fetch } from '../types.ts';

/**
 * The forge a protected release or hotfix runner reads and writes through, with the token that runner holds. Each runner token gets its
 * own forge, so the publication tag token and the configured token stay separate credentials (AGENTS.md), built the same way.
 */
export function runnerForge(url: string, token: string, send: Fetch): Forge {
  return createForgeWithAccess(
    { forge: 'forgejo', timeoutMs: 10_000, dryRun: false, dryRunRepos: new Set() },
    { url, token },
    send,
  );
}
