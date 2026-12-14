import { createForgeWithAccess } from '../forge/index.ts';
import type { Config } from '../types.ts';

type VerifyResult = { ok: true } | { ok: false; reason: string };

const unavailable: VerifyResult = { ok: false, reason: 'metadata unavailable' };

// Decides whether a managed Epic review may start: the reviewer's deploy key must be read-only and match the
// configured id and fingerprint, read through the operator-controlled metadata token. It never starts anything.
export async function verifyReviewerIdentity(
  config: Config,
  repository: string,
  fetchImpl: typeof fetch = fetch,
): Promise<VerifyResult> {
  try {
    // The managed-Epic settings live on the direct-mode config; a webhook config manages no repository.
    if (config.mode !== 'direct') return { ok: false, reason: 'repository not managed' };
    const repo = repository.trim().toLowerCase();
    if (!config.epicManagedRepos.has(repo)) return { ok: false, reason: 'repository not managed' };
    const entry = config.epicReviewers.get(repo);
    if (!entry) return { ok: false, reason: 'no reviewer configured' };
    const metadataToken = config.epicReviewerMetadataToken;
    if (!metadataToken || !metadataToken.trim()) return { ok: false, reason: 'no metadata token' };
    const access = config.forgeAccess;
    if (!access) return { ok: false, reason: 'no forge url' };
    // Only the presence of the key matters here; its value is never sent to the forge.
    const keyValue = process.env[entry.keySecret];
    if (!keyValue || !keyValue.trim()) return { ok: false, reason: 'reviewer key missing' };

    // The key is read through the forge boundary with the metadata token; the forge builds the path and sends nothing else.
    const forge = createForgeWithAccess(
      { forge: config.forge, timeoutMs: 10_000, dryRun: false, dryRunRepos: new Set() },
      { url: access.url, token: metadataToken },
      fetchImpl,
    );
    const body = await forge.deployKey?.(repo, entry.keyId).catch(() => null);
    if (body === undefined || body === null) return unavailable;
    if (typeof body !== 'object' || Array.isArray(body)) return unavailable;

    const key = body as Record<string, unknown>;
    if (key.read_only !== true) return { ok: false, reason: 'key not read-only' };
    if (key.id !== entry.keyId || key.fingerprint !== entry.fingerprint) return { ok: false, reason: 'key mismatch' };
    return { ok: true };
  } catch {
    return unavailable;
  }
}
